const libPictService = require(`pict-serviceproviderbase`);

const libFS = require('fs');
const libPath = require('path');
const libCrypto = require('crypto');
const libOrator = require('orator');
const libOratorServiceServerRestify = require(`orator-serviceserver-restify`);
const libOratorAuthentication = require('orator-authentication');
const libWebSocket = require('ws');
const libStatus = require('../services/Ultravisor-Status.cjs');
const libOutputStore = require('../services/Ultravisor-OutputStore.cjs');

// Strip a manifest down to the JSON-serializable shape the wire
// expects. The in-memory ExecutionContext can carry closures in
// PendingEvents and circular refs in WaitingTasks; this projection
// is what /Manifest/:RunHash has always returned. Used by both the
// in-memory and the bridge-backed read paths so callers see the
// same schema regardless of where the manifest came from.
function _cleanManifestForWire(pManifest)
{
	if (!pManifest) return null;
	return {
		Hash: pManifest.Hash,
		OperationHash: pManifest.OperationHash,
		OperationName: pManifest.OperationName,
		Status: pManifest.Status,
		RunMode: pManifest.RunMode,
		Live: pManifest.Live || false,
		StartTime: pManifest.StartTime,
		StopTime: pManifest.StopTime,
		ElapsedMs: pManifest.ElapsedMs,
		Output: pManifest.Output || {},
		GlobalState: pManifest.GlobalState || {},
		OperationState: pManifest.OperationState || {},
		TaskOutputs: pManifest.TaskOutputs || {},
		TaskManifests: pManifest.TaskManifests || {},
		WaitingTasks: pManifest.WaitingTasks || {},
		TimingSummary: pManifest.TimingSummary || null,
		EventLog: pManifest.EventLog || [],
		Errors: pManifest.Errors || [],
		Log: pManifest.Log || []
	};
}

// Optional follow-the-refs pass for /Manifest/:RunHash?inline=outputs.
// Default response ships ref shapes; this helper is invoked only when
// the caller explicitly asks for materialized payloads. Reads files
// synchronously off the staging dir — fine for the rare inspection
// case but not something to call from a hot path.
function _inlineIfRequested(pCleanManifest, pStagingPath, pInlineOutputs, pLogger)
{
	if (!pInlineOutputs || !pCleanManifest) return pCleanManifest;
	pCleanManifest.TaskOutputs = libOutputStore.inlineAllRefs(pStagingPath, pCleanManifest.TaskOutputs, pLogger);
	return pCleanManifest;
}

// Lightweight query-string parser. Restify's queryParser plugin is
// not enabled on this server (mounting it would change the request
// shape for every existing handler), so the few routes that need
// query params parse the URL directly. Returns an empty object when
// no query string is present.
function _parseQueryString(pURL)
{
	if (!pURL) return {};
	let tmpQ = pURL.indexOf('?');
	if (tmpQ < 0) return {};
	let tmpStr = pURL.slice(tmpQ + 1);
	let tmpOut = {};
	let tmpPairs = tmpStr.split('&');
	for (let i = 0; i < tmpPairs.length; i++)
	{
		if (!tmpPairs[i]) continue;
		let tmpEq = tmpPairs[i].indexOf('=');
		let tmpKey, tmpVal;
		if (tmpEq < 0)
		{
			tmpKey = tmpPairs[i];
			tmpVal = '';
		}
		else
		{
			tmpKey = tmpPairs[i].slice(0, tmpEq);
			tmpVal = tmpPairs[i].slice(tmpEq + 1);
		}
		try { tmpKey = decodeURIComponent(tmpKey.replace(/\+/g, ' ')); }
		catch (e) { /* leave raw */ }
		try { tmpVal = decodeURIComponent(tmpVal.replace(/\+/g, ' ')); }
		catch (e) { /* leave raw */ }
		tmpOut[tmpKey] = tmpVal;
	}
	return tmpOut;
}

class UltravisorAPIServer extends libPictService
{
	constructor(pPict, pOptions, pServiceHash)
	{
		super(pPict, pOptions, pServiceHash);

		// Phase 4 — services discover the API server through fable's
		// servicesMap (e.g. UltravisorAdmissionPolicy fans observer.*
		// events through this._broadcastQueueTopic). Set the service
		// type explicitly so the registration name is stable.
		this.serviceType = 'UltravisorAPIServer';

		// Add Restify as the default service server type
		this.fable.addServiceTypeIfNotExists('OratorServiceServer', libOratorServiceServerRestify);
		this._OratorServer = this.fable.instantiateServiceProvider('OratorServiceServer', {});

		// Add Orator as a service
		this.fable.addServiceTypeIfNotExists('Orator', libOrator);

		this._OratorAuth = null;

		// WebSocket server for real-time execution events
		this._WebSocketServer = null;
		// Map of RunHash -> Set of WebSocket clients subscribed to that run
		this._WebSocketSubscriptions = {};
		// Map of BeaconID -> WebSocket for beacon worker connections
		this._BeaconWebSockets = {};
		// Set of WebSocket clients subscribed to the queue.* topic
		// (broadcast by UltravisorBeaconScheduler).
		this._QueueSubscribers = new Set();

		// Queue-event ring buffer for GUID-anchored catch-up replay.
		//
		// Every queue.* delta the scheduler emits gets stamped with an
		// EventGUID (immutable identity) + Seq (monotonic-per-process
		// ordering hint, NOT identity) and stored here. When a client
		// reconnects with {Action:"QueueSubscribe", LastEventGUID:X},
		// we replay everything after X.
		//
		// Seq alone can't be used for identity: it resets on process
		// restart, and a persistence beacon catching up from durable
		// history would have to reconcile with whatever Seq counter
		// happens to be running. EventGUID is the only stable handle.
		//
		// Snapshot/control frames (queue.summary, queue.replay_*,
		// queue.reset) get an EventGUID for wire consistency but are
		// NOT buffered — replaying a stale summary would briefly clobber
		// correct counts, and control frames are session-scoped.
		this._QueueEventBuffer = [];
		// Phase 4 — Pillar 3: bumped from 2000 to 5000 to absorb longer
		// polling-beacon offline windows. At Phase 3 lab fixture rates
		// (~200 envelopes/min) that gives ~25 min of catch-up before a
		// poll request gets 410 Gone. Both queue.* and observer.*
		// envelopes share this ring (the Observer's broadcast hook
		// flows through the same _broadcastQueueTopic path); the
		// /Observer/Events endpoint filters by topic prefix on read.
		this._QueueEventBufferCap = 5000;
		this._QueueEventSeq = 0;

		// Phase 5 — Pillar 1+3: broadcast taps + timeline waiters.
		//
		// _BroadcastTaps: every replayable broadcast envelope is also
		// fanned out here. The Timeline aggregator registers a tap so
		// it gets every event without the overhead of a WS subscription.
		// Taps are best-effort — exceptions are swallowed; a misbehaving
		// tap doesn't break the broadcast path.
		//
		// _TimelineWaiters: long-poll waiters on /Timeline. Drained on
		// every replayable broadcast. Distinct from the LongPollManager
		// (which keys on EventGUID positions in the ring); a timeline
		// waiter wakes on any new event because the renderer wants the
		// freshest projection, not a delta from a cursor.
		this._BroadcastTaps = new Set();
		this._TimelineWaiters = new Set();

		// Manifest (per-RunHash execution event) catch-up buffers.
		//
		// Same EventGUID-anchored resync protocol as the queue side, but
		// with PER-RUN buffers instead of one global ring. A single ring
		// would either evict mid-run events (when many runs are active)
		// or be huge to compensate; per-run is cleaner because runs have
		// a clear lifecycle (created → events → ExecutionComplete →
		// dropped after a grace period). Per-run Seq counters also
		// surface gaps locally to clients ("I had Seq=7 then jumped to
		// Seq=10 — what happened to 8 and 9?") in a way a global Seq
		// shared across runs can't.
		//
		// Maps keyed by RunHash:
		//   _ManifestEventBuffers   — Array<envelope> per run
		//   _ManifestEventSeqs      — int counter per run
		//   _ManifestEventCleanupTimers — setTimeout handle per finalized run
		//
		// Buffers persist until grace period elapses after the
		// ExecutionComplete event, so a subscriber that reconnects
		// shortly after a run finishes can still get the full replay.
		this._ManifestEventBuffers = new Map();
		this._ManifestEventSeqs = new Map();
		this._ManifestEventCleanupTimers = new Map();
		this._ManifestEventBufferCapPerRun = 5000;
		this._ManifestEventGracePeriodMs = 5 * 60 * 1000;
	}

	// Topics that flow through the wire envelope but should NOT be
	// retained in the replay buffer. queue.summary is a snapshot
	// (replaying old ones would briefly show stale counts);
	// queue.replay_* and queue.reset are control frames meant for a
	// specific subscriber's resume cycle and don't belong in the
	// shared history.
	//
	// Replayable topics include the lifecycle deltas the scheduler
	// emits — queue.enqueued, queue.dispatched, queue.running,
	// queue.completed, queue.failed, queue.canceled, queue.health,
	// queue.cancel_requested, queue.reordered — plus the Phase 2
	// queue.stalled and queue.unstalled envelopes. New queue.* lifecycle
	// topics get replay for free unless they're explicitly excluded here.
	_isReplayableQueueTopic(pTopic)
	{
		if (pTopic === 'queue.summary') return false;
		if (pTopic === 'queue.replay_begin') return false;
		if (pTopic === 'queue.replay_complete') return false;
		if (pTopic === 'queue.reset') return false;
		return true;
	}

	// Find the buffer index of pGUID. Scans newest-first because the
	// common case is "client reconnected after a brief gap" — the
	// requested GUID is near the tail. Returns -1 when not found.
	_findQueueEventIndex(pGUID)
	{
		if (!pGUID) return -1;
		let tmpBuf = this._QueueEventBuffer;
		for (let i = tmpBuf.length - 1; i >= 0; i--)
		{
			if (tmpBuf[i].EventGUID === pGUID) return i;
		}
		return -1;
	}

	// Manifest analogs — the protocol is the same shape but the buffer
	// is partitioned by RunHash (see constructor).

	// Control event types are session-scoped and never buffered. They
	// also don't advance the per-run cursor (the cursor on the
	// browser side intentionally pins to the last "real" execution
	// event so a subsequent reconnect anchors against something the
	// server actually has in its buffer).
	_isReplayableExecutionEventType(pType)
	{
		if (pType === 'execution.replay_begin') return false;
		if (pType === 'execution.replay_complete') return false;
		if (pType === 'execution.reset') return false;
		return true;
	}

	_findManifestEventIndex(pRunHash, pGUID)
	{
		if (!pRunHash || !pGUID) return -1;
		let tmpBuf = this._ManifestEventBuffers.get(pRunHash);
		if (!tmpBuf) return -1;
		for (let i = tmpBuf.length - 1; i >= 0; i--)
		{
			if (tmpBuf[i].EventGUID === pGUID) return i;
		}
		return -1;
	}

	/**
	 * Get a service instance from the fable services map.
	 */
	_getService(pTypeName)
	{
		return this.fable.servicesMap[pTypeName]
			? Object.values(this.fable.servicesMap[pTypeName])[0]
			: null;
	}

	// Phase 4 — Pillar 2 helper. Fan in to ExecutionManifest.getRun for
	// each hash, falling back to the persistence bridge for hashes not
	// in memory. Returns { Manifests, NotFound } in one response. The
	// per-hash code path is identical to GET /Manifest/:RunHash so the
	// wire shape stays uniform.
	_handleManifestBatchRead(pHashes, pResponse, fNext)
	{
		let tmpManifest = this._getService('UltravisorExecutionManifest');
		let tmpBridge = this._getService('UltravisorManifestStoreBridge');
		let tmpManifests = [];
		let tmpNotFound = [];
		let tmpBridgeQueue = [];
		for (let i = 0; i < pHashes.length; i++)
		{
			let tmpHash = pHashes[i];
			let tmpRun = tmpManifest ? tmpManifest.getRun(tmpHash) : null;
			if (tmpRun)
			{
				tmpManifests.push(_cleanManifestForWire(tmpRun));
			}
			else if (tmpBridge)
			{
				tmpBridgeQueue.push(tmpHash);
			}
			else
			{
				tmpNotFound.push(tmpHash);
			}
		}
		if (tmpBridgeQueue.length === 0)
		{
			pResponse.send({ Manifests: tmpManifests, NotFound: tmpNotFound });
			return fNext();
		}
		let tmpRem = tmpBridgeQueue.length;
		let tmpDone = false;
		let fSendOnce = () =>
		{
			if (tmpDone) return;
			tmpDone = true;
			pResponse.send({ Manifests: tmpManifests, NotFound: tmpNotFound });
			return fNext();
		};
		for (let i = 0; i < tmpBridgeQueue.length; i++)
		{
			let tmpHash = tmpBridgeQueue[i];
			tmpBridge.getManifest(tmpHash).then((pResult) =>
			{
				if (pResult && pResult.Success && pResult.Manifest)
				{
					tmpManifests.push(_cleanManifestForWire(pResult.Manifest));
				}
				else
				{
					tmpNotFound.push(tmpHash);
				}
				tmpRem--;
				if (tmpRem === 0) { fSendOnce(); }
			}).catch(() =>
			{
				tmpNotFound.push(tmpHash);
				tmpRem--;
				if (tmpRem === 0) { fSendOnce(); }
			});
		}
	}

	// Phase 5 — broadcast tap registration. Aggregator (and any future
	// observability service) subscribes to every stamped envelope.
	addBroadcastTap(fTap)
	{
		if (typeof fTap !== 'function') return;
		this._BroadcastTaps.add(fTap);
	}

	removeBroadcastTap(fTap)
	{
		this._BroadcastTaps.delete(fTap);
	}

	// Phase 5 — Pillar 3 — drain waiters parked on /Timeline?waitMs=...
	// Each waiter re-runs its own projection; we just remove + invoke.
	_drainTimelineWaiters()
	{
		if (!this._TimelineWaiters || this._TimelineWaiters.size === 0) return;
		let tmpWaiters = Array.from(this._TimelineWaiters);
		this._TimelineWaiters.clear();
		for (let i = 0; i < tmpWaiters.length; i++)
		{
			let tmpW = tmpWaiters[i];
			if (tmpW._Settled) continue;
			tmpW._Settled = true;
			if (tmpW.TimeoutHandle)
			{
				try { clearTimeout(tmpW.TimeoutHandle); } catch (pErr) { /* ignore */ }
			}
			try { tmpW.fSatisfy(); } catch (pErr) { /* best effort */ }
		}
	}

	// Phase 5 — Pillar 3 — /Timeline request handler.
	//
	// Resolves relative time ("now-2m" / "now+30s"), reads historical
	// past via the store, projects present + future via the projector,
	// optionally LOD-buckets the past, optionally registers a long-poll
	// waiter for live tail.
	_handleTimelineRequest(pRequest, pResponse, fNext)
	{
		let tmpQuery = _parseQueryString(pRequest.url || '');
		let tmpNow = new Date();
		let tmpNowMs = tmpNow.getTime();
		let tmpNowIso = tmpNow.toISOString();
		let tmpFromIso = this._resolveRelativeTime(tmpQuery.from, tmpNowMs)
			|| new Date(tmpNowMs - 5 * 60 * 1000).toISOString();
		let tmpToIso = this._resolveRelativeTime(tmpQuery.to, tmpNowMs)
			|| new Date(tmpNowMs + 30 * 1000).toISOString();
		if (tmpFromIso > tmpToIso)
		{
			pResponse.send(400, { Error: '"from" must be <= "to"' });
			return fNext();
		}
		let tmpCaps = (tmpQuery.capability || '')
			.split(',').map((pS) => pS.trim()).filter((pS) => pS.length > 0);
		let tmpRunHashes = (tmpQuery.runHash || '')
			.split(',').map((pS) => pS.trim()).filter((pS) => pS.length > 0);
		let tmpFutureLimit = parseInt(tmpQuery.futureLimit, 10);
		if (!Number.isFinite(tmpFutureLimit) || tmpFutureLimit < 0) { tmpFutureLimit = 32; }
		if (tmpFutureLimit > 256) { tmpFutureLimit = 256; }
		let tmpBucket = (tmpQuery.bucket || 'auto');
		let tmpWaitMs = parseInt(tmpQuery.waitMs, 10);
		if (!Number.isFinite(tmpWaitMs) || tmpWaitMs < 0) { tmpWaitMs = 0; }
		if (tmpWaitMs > 60000) { tmpWaitMs = 60000; }

		let fBuildBody = function ()
		{
			return this._buildTimelineBody(
				tmpFromIso, tmpToIso, tmpCaps, tmpRunHashes, tmpFutureLimit, tmpBucket);
		}.bind(this);

		// Build an immediate response. If the body is non-empty or
		// waitMs=0, send now. Otherwise register a waiter.
		let tmpBody = fBuildBody();
		let fHasContent = function (pBody)
		{
			let tmpAny = (pBody.Past && pBody.Past.length > 0)
				|| (pBody.Buckets && pBody.Buckets.length > 0)
				|| (pBody.Present && pBody.Present.length > 0)
				|| (pBody.Future && pBody.Future.length > 0);
			return tmpAny;
		};
		if (tmpWaitMs === 0 || fHasContent(tmpBody))
		{
			pResponse.send(tmpBody);
			return fNext();
		}

		let tmpWaiter =
		{
			RegisteredAt:  Date.now(),
			TimeoutHandle: null,
			_Settled:      false,
			fSatisfy: function ()
			{
				let tmpRefreshed = fBuildBody();
				pResponse.send(tmpRefreshed);
				fNext();
			},
			fTimeout: function ()
			{
				let tmpRefreshed = fBuildBody();
				pResponse.send(tmpRefreshed);
				fNext();
			}
		};
		this._TimelineWaiters.add(tmpWaiter);
		tmpWaiter.TimeoutHandle = setTimeout(function ()
		{
			if (tmpWaiter._Settled) return;
			tmpWaiter._Settled = true;
			this._TimelineWaiters.delete(tmpWaiter);
			tmpWaiter.fTimeout();
		}.bind(this), tmpWaitMs);

		try
		{
			pRequest.connection && pRequest.connection.on('close', function ()
			{
				if (tmpWaiter._Settled) return;
				tmpWaiter._Settled = true;
				this._TimelineWaiters.delete(tmpWaiter);
				if (tmpWaiter.TimeoutHandle)
				{
					try { clearTimeout(tmpWaiter.TimeoutHandle); } catch (pErr) { /* ignore */ }
				}
			}.bind(this));
		}
		catch (pErr) { /* best effort */ }
	}

	// Phase 7 — anomaly scoring. v1 is the static-threshold scorer the
	// plan in uv-timeline-views-future.md calls for as the cheap first
	// pass. We bucket the same timeline data the spine reads, then mark
	// any bucket whose Failed or Stalled count exceeds a threshold as a
	// spike (Score = count / threshold, clamped). The shape is forward-
	// compatible with the rolling-baseline upgrade: each entry has both
	// Observed and Baseline so the client can render either dimension.
	_handleTimelineAnomaliesRequest(pRequest, pResponse, fNext)
	{
		let tmpQuery = _parseQueryString(pRequest.url || '');
		let tmpNowMs = Date.now();
		let tmpFromIso = this._resolveRelativeTime(tmpQuery.from, tmpNowMs)
			|| new Date(tmpNowMs - 60 * 60 * 1000).toISOString();
		let tmpToIso = this._resolveRelativeTime(tmpQuery.to, tmpNowMs)
			|| new Date(tmpNowMs).toISOString();
		if (tmpFromIso > tmpToIso)
		{
			pResponse.send(400, { Error: '"from" must be <= "to"' });
			return fNext();
		}

		// Thresholds (overridable via query for ops tuning).
		let tmpFailThresh = parseInt(tmpQuery.failThreshold, 10);
		if (!Number.isFinite(tmpFailThresh) || tmpFailThresh <= 0) { tmpFailThresh = 5; }
		let tmpStallThresh = parseInt(tmpQuery.stallThreshold, 10);
		if (!Number.isFinite(tmpStallThresh) || tmpStallThresh <= 0) { tmpStallThresh = 3; }
		let tmpDenyThresh = parseInt(tmpQuery.denyThreshold, 10);
		if (!Number.isFinite(tmpDenyThresh) || tmpDenyThresh <= 0) { tmpDenyThresh = 1; }

		// Reuse the timeline body's bucketing — pass bucket=auto so the
		// resolver picks the natural granularity.
		let tmpBody = this._buildTimelineBody(
			tmpFromIso, tmpToIso, [], [], 0, tmpQuery.bucket || 'auto');
		let tmpBuckets = (tmpBody && Array.isArray(tmpBody.Buckets)) ? tmpBody.Buckets : [];

		let tmpAnomalies = [];
		for (let i = 0; i < tmpBuckets.length; i++)
		{
			let tmpB = tmpBuckets[i];
			let tmpTypes  = tmpB.ByEventType || {};
			let tmpStatus = tmpB.ByStatus || {};
			let tmpFailed = (tmpTypes.Failed   || 0) + (tmpStatus.Failed  || 0);
			let tmpStalled= (tmpTypes.Stalled  || 0) + (tmpTypes['Workitem.Stranded'] || 0)
							+ (tmpStatus.Stalled || 0);
			let tmpDenied = (tmpTypes['Admission.Denied'] || 0) + (tmpTypes['admission.denied'] || 0);

			let tmpEntries = [];
			if (tmpFailed >= tmpFailThresh)
			{
				tmpEntries.push({
					EventType: 'Failed',
					Observed:  tmpFailed,
					Baseline:  tmpFailThresh,
					Score:     Math.min(4, tmpFailed / tmpFailThresh)
				});
			}
			if (tmpStalled >= tmpStallThresh)
			{
				tmpEntries.push({
					EventType: 'Stalled',
					Observed:  tmpStalled,
					Baseline:  tmpStallThresh,
					Score:     Math.min(4, tmpStalled / tmpStallThresh)
				});
			}
			if (tmpDenied >= tmpDenyThresh)
			{
				tmpEntries.push({
					EventType: 'Admission.Denied',
					Observed:  tmpDenied,
					Baseline:  tmpDenyThresh,
					Score:     Math.min(4, tmpDenied / tmpDenyThresh)
				});
			}

			for (let j = 0; j < tmpEntries.length; j++)
			{
				tmpAnomalies.push({
					At:         tmpB.At,
					DurationMs: tmpB.DurationMs,
					EventType:  tmpEntries[j].EventType,
					Observed:   tmpEntries[j].Observed,
					Baseline:   tmpEntries[j].Baseline,
					Score:      tmpEntries[j].Score
				});
			}
		}

		pResponse.send(
		{
			From:      tmpFromIso,
			To:        tmpToIso,
			Now:       new Date().toISOString(),
			Mode:      'static-threshold',
			BucketCount: tmpBuckets.length,
			Anomalies: tmpAnomalies
		});
		return fNext();
	}

	_buildTimelineBody(pFromIso, pToIso, pCaps, pRunHashes, pFutureLimit, pBucket)
	{
		let tmpStore = this._getService('UltravisorTimelineStore');
		let tmpCoord = this._getService('UltravisorBeaconCoordinator');
		let tmpObs   = this._getService('UltravisorObserver');
		let tmpProj  = require('../services/Ultravisor-TimelineProjector.cjs');

		let tmpNowIso = new Date().toISOString();
		let tmpNowMs = Date.now();
		let tmpToMs = Date.parse(pToIso) || tmpNowMs;
		let tmpFromMs = Date.parse(pFromIso) || (tmpNowMs - 5 * 60 * 1000);

		// Past: read from store, capped at To = min(now, requestedTo).
		let tmpPastTo = pToIso < tmpNowIso ? pToIso : tmpNowIso;
		let tmpPastBlock = { Records: [], More: false };
		if (tmpStore && typeof tmpStore.readRange === 'function')
		{
			tmpPastBlock = tmpStore.readRange({
				FromIso:        pFromIso,
				ToIso:          tmpPastTo,
				Capabilities:   pCaps.length > 0 ? pCaps : null,
				RunHashes:      pRunHashes.length > 0 ? pRunHashes : null,
				IncludeArchive: this._shouldIncludeArchive(pFromIso),
				Limit:          10000
			}) || { Records: [], More: false };
		}

		// Present: project only when "now" falls inside the window.
		let tmpPresent = [];
		if (tmpFromMs <= tmpNowMs && tmpNowMs < tmpToMs)
		{
			tmpPresent = tmpProj.projectPresent(tmpCoord, tmpNowIso) || [];
			tmpPresent = this._filterByCapsAndRuns(tmpPresent, pCaps, pRunHashes);
		}

		// Future: project only when To > now.
		let tmpFuture = [];
		if (tmpToMs > tmpNowMs)
		{
			tmpFuture = tmpProj.projectFuture(tmpCoord, tmpObs, tmpNowIso, pFutureLimit) || [];
			tmpFuture = this._filterByCapsAndRuns(tmpFuture, pCaps, pRunHashes);
			// Drop predictions past the requested To.
			tmpFuture = tmpFuture.filter(function (pR)
			{
				if (!pR.PredictedAtIso) return true; // ETA-unknown rows still belong
				return pR.PredictedAtIso <= pToIso;
			});
		}

		// LOD bucketing — applied to Past only.
		let tmpBucketSec = this._resolveBucketSeconds(pBucket, tmpFromMs, tmpToMs);
		let tmpBuckets = null;
		let tmpPastOut = tmpPastBlock.Records;
		if (tmpBucketSec > 0)
		{
			tmpBuckets = this._aggregateBuckets(tmpPastOut, tmpFromMs, tmpToMs, tmpBucketSec);
			tmpPastOut = [];
		}

		let tmpCursor = '';
		if (tmpPastBlock.Records.length > 0)
		{
			tmpCursor = tmpPastBlock.Records[tmpPastBlock.Records.length - 1].EventGUID;
		}

		return {
			From:     pFromIso,
			To:       pToIso,
			Now:      tmpNowIso,
			Past:     tmpPastOut,
			Present:  tmpPresent,
			Future:   tmpFuture,
			Buckets:  tmpBuckets,
			Cursor:   tmpCursor,
			More:     !!tmpPastBlock.More
		};
	}

	// Resolve "now", "now-2m", "now+30s", "now-1h", "now-7d", or an ISO
	// string. Returns null if pSpec is empty/missing.
	_resolveRelativeTime(pSpec, pNowMs)
	{
		if (!pSpec) return null;
		let tmpStr = String(pSpec).trim();
		if (tmpStr === 'now') return new Date(pNowMs).toISOString();
		let tmpMatch = tmpStr.match(/^now\s*([+-])\s*(\d+)\s*([smhd])?$/i);
		if (tmpMatch)
		{
			let tmpSign = tmpMatch[1] === '-' ? -1 : 1;
			let tmpVal = parseInt(tmpMatch[2], 10);
			let tmpUnit = (tmpMatch[3] || 's').toLowerCase();
			let tmpMul = tmpUnit === 'd' ? 86400000
				: tmpUnit === 'h' ? 3600000
				: tmpUnit === 'm' ? 60000
				: 1000;
			return new Date(pNowMs + tmpSign * tmpVal * tmpMul).toISOString();
		}
		// Treat anything else as ISO; let Date.parse validate.
		let tmpMs = Date.parse(tmpStr);
		if (!Number.isFinite(tmpMs)) return null;
		return new Date(tmpMs).toISOString();
	}

	// "auto" | "raw" | "<duration>" → seconds-per-bucket. Returns 0 to
	// signal raw (no bucketing).
	_resolveBucketSeconds(pBucketSpec, pFromMs, pToMs)
	{
		let tmpSpec = String(pBucketSpec || 'auto').toLowerCase();
		if (tmpSpec === 'raw') return 0;
		if (tmpSpec === 'auto')
		{
			let tmpSpanMs = Math.max(0, pToMs - pFromMs);
			if (tmpSpanMs < 5 * 60 * 1000) return 0;            // < 5 min: raw
			if (tmpSpanMs < 60 * 60 * 1000) return 5;           // < 1 hr:  5s buckets
			if (tmpSpanMs < 24 * 60 * 60 * 1000) return 60;     // < 1 day: 1m buckets
			return 300;                                          // ≥ 1 day: 5m buckets
		}
		// Explicit unit form: 1s / 5s / 1m / 5m / 1h
		let tmpMatch = tmpSpec.match(/^(\d+)\s*([smh])$/);
		if (!tmpMatch) return 0;
		let tmpVal = parseInt(tmpMatch[1], 10);
		let tmpUnit = tmpMatch[2];
		return tmpUnit === 'h' ? tmpVal * 3600
			: tmpUnit === 'm' ? tmpVal * 60
			: tmpVal;
	}

	// Group raw past records into time buckets anchored to ABSOLUTE
	// epoch time (snapped to the bucket size), NOT to the request's
	// From. Anchoring to From means two requests with different From
	// values get different bucket boundaries for the same records, so
	// any client that pans the window sees the histogram visibly hop
	// around between fetches. Absolute-time anchoring keeps a record
	// in the same bucket regardless of which window it was fetched in.
	_aggregateBuckets(pRecords, pFromMs, pToMs, pBucketSec)
	{
		let tmpBucketMs = pBucketSec * 1000;
		let tmpBuckets = new Map();
		for (let i = 0; i < pRecords.length; i++)
		{
			let tmpR = pRecords[i];
			let tmpAtMs = Date.parse(tmpR.At) || pFromMs;
			let tmpStart = Math.floor(tmpAtMs / tmpBucketMs) * tmpBucketMs;
			let tmpKey = String(tmpStart);
			if (!tmpBuckets.has(tmpKey))
			{
				tmpBuckets.set(tmpKey, {
					At:           new Date(tmpStart).toISOString(),
					DurationMs:   tmpBucketMs,
					Count:        0,
					ByEventType:  {},
					ByCapability: {},
					ByStatus:     {}
				});
			}
			let tmpBucket = tmpBuckets.get(tmpKey);
			tmpBucket.Count++;
			let tmpET = tmpR.EventType || 'Unknown';
			let tmpCap = tmpR.Capability || '';
			let tmpStatus = tmpR.Status || '';
			tmpBucket.ByEventType[tmpET]   = (tmpBucket.ByEventType[tmpET]   || 0) + 1;
			if (tmpCap)    { tmpBucket.ByCapability[tmpCap]   = (tmpBucket.ByCapability[tmpCap]   || 0) + 1; }
			if (tmpStatus) { tmpBucket.ByStatus[tmpStatus]    = (tmpBucket.ByStatus[tmpStatus]    || 0) + 1; }
		}
		let tmpOut = [];
		tmpBuckets.forEach(function (pV) { tmpOut.push(pV); });
		tmpOut.sort(function (pA, pB) { return pA.At < pB.At ? -1 : pA.At > pB.At ? 1 : 0; });
		return tmpOut;
	}

	_filterByCapsAndRuns(pRecords, pCaps, pRunHashes)
	{
		if ((!pCaps || pCaps.length === 0) && (!pRunHashes || pRunHashes.length === 0))
		{
			return pRecords;
		}
		let tmpCapSet = new Set(pCaps || []);
		let tmpRunSet = new Set(pRunHashes || []);
		return pRecords.filter(function (pR)
		{
			if (tmpCapSet.size > 0 && !tmpCapSet.has(pR.Capability)) return false;
			if (tmpRunSet.size > 0 && !tmpRunSet.has(pR.RunHash)) return false;
			return true;
		});
	}

	_shouldIncludeArchive(pFromIso)
	{
		// Heuristic: include archive only when From reaches into
		// territory the hot table doesn't cover. Hot retention is
		// ~30 days by default; if From is older than 25 days we
		// query both. Cheap conservatism — the archive read is a
		// no-op when nothing's archived yet.
		try
		{
			let tmpFromMs = Date.parse(pFromIso);
			if (!Number.isFinite(tmpFromMs)) return false;
			return (Date.now() - tmpFromMs) > 25 * 86400 * 1000;
		}
		catch (pErr) { return false; }
	}

	// Phase 4 — Pillar 3 helper. Shared between /Queue/Events and
	// /Observer/Events. The bucket name distinguishes which long-poll
	// queue the waiter goes into; the topic prefix optionally filters
	// the returned envelopes (observer.* only, etc.).
	_handleLongPollRequest(pRequest, pResponse, fNext, pBucketName, pTopicPrefix)
	{
		let tmpQuery = _parseQueryString(pRequest.url || '');
		let tmpSince = tmpQuery.since || '';
		let tmpLimit = parseInt(tmpQuery.limit, 10);
		if (!Number.isFinite(tmpLimit) || tmpLimit <= 0) { tmpLimit = 500; }
		if (tmpLimit > 5000) { tmpLimit = 5000; }
		let tmpWaitMs = parseInt(tmpQuery.waitMs, 10);
		if (!Number.isFinite(tmpWaitMs) || tmpWaitMs < 0) { tmpWaitMs = 0; }
		if (tmpWaitMs > 60000) { tmpWaitMs = 60000; }

		let fFilter = (pEnvelopes) =>
		{
			if (!pTopicPrefix) return pEnvelopes;
			let tmpOut = [];
			for (let i = 0; i < pEnvelopes.length; i++)
			{
				if (pEnvelopes[i] && pEnvelopes[i].Topic
					&& pEnvelopes[i].Topic.indexOf(pTopicPrefix) === 0)
				{
					tmpOut.push(pEnvelopes[i]);
				}
			}
			return tmpOut;
		};

		// 410 Gone if `since` was supplied and is no longer in the ring.
		// The empty-since case is the cold-start path; we hand back
		// whatever's currently buffered so the client can pick a cursor.
		let tmpStartIdx = -1;
		if (tmpSince)
		{
			tmpStartIdx = this._findQueueEventIndex(tmpSince);
			if (tmpStartIdx < 0)
			{
				pResponse.send(410, {
					Reason: 'history-too-old',
					Hint: 'fetch /Observer/Snapshot, then resume polling from the latest Cursor'
				});
				return fNext();
			}
		}

		let tmpBuffer = this._QueueEventBuffer;
		let tmpAvailableAll = tmpStartIdx >= 0 ? tmpBuffer.slice(tmpStartIdx + 1) : tmpBuffer.slice();
		let tmpAvailable = fFilter(tmpAvailableAll);

		let fSendImmediate = (pEnvelopes, pMore) =>
		{
			let tmpOut = pEnvelopes.slice(0, tmpLimit);
			let tmpMore = pMore || (pEnvelopes.length > tmpLimit);
			let tmpCursor = tmpOut.length > 0
				? tmpOut[tmpOut.length - 1].EventGUID
				: tmpSince || '';
			pResponse.send({ Events: tmpOut, Cursor: tmpCursor, More: !!tmpMore });
			return fNext();
		};

		if (tmpAvailable.length > 0 || tmpWaitMs === 0)
		{
			return fSendImmediate(tmpAvailable, false);
		}

		// Long-poll path. Try to register a waiter; cap-exceeded → 503.
		let tmpLP = this._getService('UltravisorLongPollManager');
		if (!tmpLP)
		{
			return fSendImmediate([], false);
		}

		let tmpWaiter =
		{
			BucketName: pBucketName,
			SinceGUID: tmpSince,
			Limit: tmpLimit,
			RegisteredAt: Date.now(),
			TimeoutHandle: null,
			fSatisfy: (pEnvelopes, pMore) =>
			{
				let tmpFiltered = fFilter(pEnvelopes);
				if (tmpFiltered.length === 0)
				{
					// All filtered out — stay asleep by re-registering.
					// Cheap retry; cap-exceeded handled below same as
					// the cold path.
					if (!tmpLP.register(tmpWaiter))
					{
						pResponse.send({
							Events: [],
							Cursor: tmpSince || '',
							More: false
						});
						fNext();
					}
					return;
				}
				let tmpOut = tmpFiltered.slice(0, tmpLimit);
				let tmpCursor = tmpOut[tmpOut.length - 1].EventGUID;
				pResponse.send({
					Events: tmpOut,
					Cursor: tmpCursor,
					More: pMore || tmpFiltered.length > tmpLimit
				});
				fNext();
			},
			fTimeout: () =>
			{
				pResponse.send({
					Events: [],
					Cursor: tmpSince || '',
					More: false
				});
				fNext();
			}
		};

		if (!tmpLP.register(tmpWaiter))
		{
			try { pResponse.setHeader('Retry-After', '5'); }
			catch (pErr) { /* best effort */ }
			pResponse.send(503, { Error: 'Too many concurrent long-poll waiters; retry shortly.' });
			return fNext();
		}

		// Arm the per-waiter timeout. ms-precision is fine; the manager
		// guarantees at-most-once across (fSatisfy, fTimeout).
		tmpWaiter.TimeoutHandle = setTimeout(() =>
		{
			tmpLP.cancel(tmpWaiter);
			tmpWaiter.fTimeout();
		}, tmpWaitMs);

		// Client disconnect → settle without responding (response is
		// already broken; further writes would just throw).
		try
		{
			pRequest.connection && pRequest.connection.on('close', () =>
			{
				tmpLP.cancel(tmpWaiter);
			});
		}
		catch (pErr) { /* best effort */ }
	}

	// Phase 4 — Pillar 4 hook. Real implementation lives on the
	// UltravisorAdmissionPolicy service; if it isn't wired up yet (older
	// deploy or unit test fixture), this returns admitted unconditionally
	// so the handler stays compatible with the pre-Phase-4 contract.
	//
	// pCategory is one of 'enqueue' | 'readonly'. Read-only routes never
	// admission-deny — they're capped only by the per-client rate limit
	// (also enforced inside the policy service).
	_admissionGate(pRequest, pResponse, pCategory)
	{
		let tmpPolicy = this._getService('UltravisorAdmissionPolicy');
		if (!tmpPolicy || typeof tmpPolicy.evaluate !== 'function')
		{
			return { Admitted: true };
		}
		let tmpDecision = tmpPolicy.evaluate(pRequest, pCategory || 'enqueue');
		if (tmpDecision && tmpDecision.Admitted) { return tmpDecision; }
		// Denied — emit 429 with Retry-After + structured body.
		let tmpRetryAfter = tmpDecision && tmpDecision.RetryAfterSeconds
			? tmpDecision.RetryAfterSeconds : 30;
		try { pResponse.setHeader('Retry-After', String(tmpRetryAfter)); }
		catch (pErr) { /* best effort */ }
		pResponse.send(429, Object.assign(
			{
				Error: 'Admission denied',
				Reason: (tmpDecision && tmpDecision.Reason) || 'admission_denied',
				RetryAfterSeconds: tmpRetryAfter
			}, tmpDecision && tmpDecision.Detail ? tmpDecision.Detail : {}));
		return { Admitted: false };
	}

	/**
	 * True when this UV is running secured (non-promiscuous) and therefore
	 * must require credentials on the protected surface.
	 *
	 * The authoritative signal is the operator's explicit
	 * `UltravisorNonPromiscuous` config flag — the SAME switch that already
	 * gates beacon-join admission (_admitBeaconForRegistration).  That flag,
	 * not the incidental presence of an auth-beacon, is what declares the
	 * mesh secured: with it set we fail closed immediately, including during
	 * the bootstrap window before the auth-beacon has connected.
	 *
	 * A connected auth-beacon is also honoured as a safety net so the
	 * protected surface is never served unauthenticated merely because the
	 * flag was missed — enforcement is thus never weaker than the flag
	 * alone.  (If you want the flag to be the *sole* signal, drop the bridge
	 * check below.)
	 */
	_isSecuredMode()
	{
		let tmpConfig = (this.fable && this.fable.ProgramConfiguration) || {};
		if (tmpConfig.UltravisorNonPromiscuous)
		{
			return true;
		}
		let tmpBridge = this._getService('UltravisorAuthBeaconBridge');
		return !!(tmpBridge
			&& typeof tmpBridge.isAvailable === 'function'
			&& tmpBridge.isAvailable());
	}

	/**
	 * Resolve the principal for a request WITHOUT emitting any response.
	 *
	 * Returns:
	 *   - a real session object when a valid cookie/token is presented,
	 *   - a synthetic anonymous session (Anonymous: true) when this UV is
	 *     running promiscuously (not secured — see _isSecuredMode()),
	 *   - null when this UV is secured (non-promiscuous) and no valid session
	 *     was presented (the caller decides how to reject).
	 *
	 * This is the single source of truth for "who is this request?" -- both
	 * the per-route _requireSession() guard and the global
	 * _enforceAuthentication() gate flow through it, so the two can never
	 * drift.  The resolved value is memoized on the request so a request
	 * that passes the gate and then hits a route which also calls
	 * _requireSession() resolves the session only once.
	 */
	_resolveSession(pRequest)
	{
		if (pRequest && pRequest._UltravisorSession)
		{
			return pRequest._UltravisorSession;
		}

		// Resolve the orator-auth session (cookie/token) if one is present.
		// `_OratorAuth` is wired unconditionally during startup; the guard
		// is preserved only for a theoretical pre-init request.
		let tmpResolved = null;
		let tmpSession = this._OratorAuth ? this._OratorAuth.getSessionForRequest(pRequest) : null;
		if (tmpSession)
		{
			tmpResolved = tmpSession;
		}
		else
		{
			// No valid session.  In secured (non-promiscuous) mode a missing
			// session is a hard failure -- return null so the caller 401s,
			// failing closed even before an auth-beacon has connected.  In
			// promiscuous mode, synthesize an anonymous session so a
			// beacon-less UV stays genuinely open.
			tmpResolved = this._isSecuredMode() ? null : this._anonymousSession();
		}

		if (pRequest && tmpResolved)
		{
			pRequest._UltravisorSession = tmpResolved;
		}
		return tmpResolved;
	}

	_requireSession(pRequest, pResponse, fNext)
	{
		let tmpSession = this._resolveSession(pRequest);
		if (tmpSession)
		{
			return tmpSession;
		}

		pResponse.send(401, { Error: 'Authentication required.', LoggedIn: false });
		fNext();
		return null;
	}

	/**
	 * An opt-in hub flag: on when fable.ProgramConfiguration or
	 * fable.settings holds true or "true" for it. Neither source outranks
	 * the other, so a false that state persistence wrote into one cannot
	 * hide a true set in the other. Plain property reads; never throws.
	 */
	_isOptInFlagOn(pKey)
	{
		let tmpConfig = (this.fable && this.fable.ProgramConfiguration) || {};
		let tmpSettings = (this.fable && this.fable.settings) || {};
		return (tmpConfig[pKey] === true || tmpConfig[pKey] === 'true'
			|| tmpSettings[pKey] === true || tmpSettings[pKey] === 'true');
	}

	/**
	 * Opt-in (UltravisorRedactAuthDispatchSettings). The Settings of an
	 * Authentication work item hold the credential the hub is checking (a
	 * beacon's JoinSecret, a password, a bootstrap token) and its Result can
	 * hold a session token, and GET /Beacon/Work and GET /Beacon/Queue return
	 * live work items to any hub session. When the key is on, this returns a
	 * shallow copy of the list with those fields blanked on Authentication
	 * items; the in-memory items are never touched. Off by default: the list
	 * is returned unchanged, so the response is byte-identical.
	 *
	 * @param {Array<object>} pItems
	 * @returns {Array<object>}
	 */
	_redactAuthWorkItems(pItems)
	{
		if (!Array.isArray(pItems) || !this._isOptInFlagOn('UltravisorRedactAuthDispatchSettings'))
		{
			return pItems;
		}
		return pItems.map((pItem) =>
		{
			if (!pItem || pItem.Capability !== 'Authentication')
			{
				return pItem;
			}
			let tmpCopy = Object.assign({}, pItem);
			tmpCopy.Settings = { Redacted: true };
			if ('Outputs' in tmpCopy) { tmpCopy.Outputs = { Redacted: true }; }
			if ('Result' in tmpCopy) { tmpCopy.Result = { Redacted: true }; }
			return tmpCopy;
		});
	}

	/**
	 * Opt-in (UltravisorRefuseAuthenticationDispatch). Authentication work
	 * is the hub's own: the auth beacon bridge dispatches it in-process.
	 * Refusing it on the HTTP dispatch routes stops a session holder from
	 * using the auth beacon to test passwords, tokens and join secrets, or
	 * from reaching the AUTH_*User actions around the /1.0/Users admin
	 * check. The capability is checked first, so other traffic reads no
	 * config at all.
	 *
	 * @returns {boolean} true when refused; the response has been sent
	 */
	_refuseReservedCapability(pBody, pResponse, fNext)
	{
		if (!pBody || pBody.Capability !== 'Authentication')
		{
			return false;
		}
		if (!this._isOptInFlagOn('UltravisorRefuseAuthenticationDispatch'))
		{
			return false;
		}
		this.log.warn('Ultravisor: refused HTTP dispatch of the reserved capability [Authentication].');
		pResponse.send(403, { Success: false, Error: 'Capability [Authentication] is reserved for the hub and cannot be dispatched over HTTP.' });
		fNext();
		return true;
	}

	/**
	 * RequireAffinityMatch says only the beacon whose Name is the
	 * AffinityKey may run the item. With a blank AffinityKey it names no
	 * beacon, so no beacon may ever take it. Refusing it here, before
	 * anything is queued or a run is minted, tells the caller at once: a
	 * held item would sit Pending for good, since the work-item timeout
	 * never runs on Pending items, and a caller that treats an accepted
	 * enqueue as sent would wait on it forever. Before 1.3.29 such an item
	 * went to any capable beacon.
	 *
	 * @returns {boolean} true when refused; the response has been sent
	 */
	_refuseUnnamedStrictAffinity(pBody, pResponse, fNext)
	{
		if (!pBody || !pBody.RequireAffinityMatch)
		{
			return false;
		}
		let tmpAffinityKey = (pBody.AffinityKey === undefined || pBody.AffinityKey === null) ? '' : String(pBody.AffinityKey).trim();
		if (tmpAffinityKey)
		{
			return false;
		}
		this.log.warn(`Ultravisor: refused a RequireAffinityMatch work item with no AffinityKey (${pBody.Capability}/${pBody.Action || ''}).`);
		pResponse.send(400, { Success: false, Error: 'RequireAffinityMatch is set but AffinityKey is empty: no beacon is named to run this work item, so it was not queued.' });
		fNext();
		return true;
	}

	/**
	 * Synthetic session handed back when no auth provider can validate
	 * a real one.  Carries an `Anonymous: true` marker so routes that
	 * need authenticated access can detect and reject it cleanly.  A
	 * fixed `SessionID: 'anonymous'` makes audit trails legible.
	 */
	_anonymousSession()
	{
		return {
			SessionID:     'anonymous',
			IDUser:        0,
			UserID:        0,
			Anonymous:     true,
			Authenticated: false
		};
	}

	/**
	 * Global authentication gate.  Registered as an Orator/restify `use`
	 * handler so it runs after routing but before every route's own
	 * handlers, across the entire HTTP surface of this server.
	 *
	 * This is the server-side half of "enforce login when not promiscuous".
	 * Historically only the ~19 beacon worker-protocol routes called
	 * _requireSession(); the whole human-facing management/API surface
	 * (GET /Beacon, /Operation, /Schedule, /Manifest, /Timeline, /Fleet and
	 * their writes) was reachable by any unauthenticated client, with the
	 * web UI as the only gate.  This gate closes that.
	 *
	 * Mode-aware, mirroring _resolveSession() / _isSecuredMode():
	 *   - Promiscuous (not secured): every request resolves to an anonymous
	 *     session and passes -- behaviour identical to before.
	 *   - Secured (UltravisorNonPromiscuous set, or an auth-beacon connected):
	 *     a valid session is required for everything except the exempt routes
	 *     (see _isAuthExemptRoute); anything else gets a 401.  Beacons
	 *     register and authenticate over WebSocket (which bypasses this HTTP
	 *     gate), and their HTTP worker routes already required a session in
	 *     secured mode -- so the mesh is unaffected.
	 */
	_enforceAuthentication(pRequest, pResponse, fNext)
	{
		if (this._isAuthExemptRoute(pRequest))
		{
			return fNext();
		}

		// Promiscuous -> anonymous session (passes); authenticated with a
		// valid session -> passes; authenticated without one -> null.
		let tmpSession = this._resolveSession(pRequest);
		if (tmpSession)
		{
			return fNext();
		}

		// Authenticated mode, no valid session: reject and stop the chain.
		// next(false) short-circuits restify's use-chain so the matched
		// route handler never runs.
		pResponse.send(401, { Error: 'Authentication required.', LoggedIn: false });
		return fNext(false);
	}

	/**
	 * Routes that must stay reachable without a session even in
	 * authenticated mode -- otherwise the UV would be unusable (you could
	 * never load the login page or sign in).  Decided from the routed path
	 * pattern (pRequest.route.path) and the raw request URL:
	 *
	 *   - the static web UI ('/*') and the root redirect ('/') -- the
	 *     browser must fetch these to render the login screen at all;
	 *   - GET /status and /package -- the UI reads these before login to
	 *     discover the auth mode (and thus whether to show the login screen);
	 *   - POST /Beacon/BootstrapAdmin -- the one-time first-admin bootstrap,
	 *     the chicken-and-egg path that necessarily precedes any session;
	 *   - the orator-auth namespace ('/1.0/...') -- login, session check,
	 *     logout, and the admin-gated /Users CRUD, all of which enforce
	 *     their own session/IsAdmin checks downstream.
	 */
	_isAuthExemptRoute(pRequest)
	{
		let tmpRoutePath = (pRequest && pRequest.route && pRequest.route.path) ? pRequest.route.path : '';

		// Static web UI catch-all + root redirect.
		if (tmpRoutePath === '/*' || tmpRoutePath === '/')
		{
			return true;
		}

		// Bootstrap metadata the UI reads before any session exists.
		if (tmpRoutePath === '/status' || tmpRoutePath === '/package' || tmpRoutePath === '/Beacon/BootstrapAdmin')
		{
			return true;
		}

		// orator-auth namespace (login / session / user management).  Match
		// the raw URL prefix too, since these routes are mounted by
		// orator-auth and we don't want to depend solely on route.path.
		let tmpUrlPath = (pRequest && pRequest.url) ? pRequest.url : '';
		let tmpQueryAt = tmpUrlPath.indexOf('?');
		if (tmpQueryAt >= 0) { tmpUrlPath = tmpUrlPath.slice(0, tmpQueryAt); }
		if (tmpRoutePath.indexOf('/1.0/') === 0 || tmpUrlPath.indexOf('/1.0/') === 0)
		{
			return true;
		}

		return false;
	}

	wireEndpoints(fCallback)
	{
		if (!this._Orator)
		{
			return fCallback(new Error(`Ultravisor API Server: Cannot wire endpoints; Orator service is not initialized.`));
		}

		// --- Package / Status ---
		this._OratorServer.get
			(
				'/package',
				function (pRequest, pResponse, fNext)
				{
					pResponse.send(this.pict.settings.Package);
					return fNext();
				}.bind(this)
			);

		this._OratorServer.get
			(
				'/status',
				function (pRequest, pResponse, fNext)
				{
					let tmpHypervisor = this._getService('UltravisorHypervisor');
					// AuthEnabled / AuthMode track whether this UV is secured
					// (non-promiscuous).  Driven by _isSecuredMode() — the
					// UltravisorNonPromiscuous flag, with a connected
					// auth-beacon as a safety net — so the UI's login screen
					// and the server's HTTP auth gate always agree on whether
					// credentials are required.
					let tmpBridge = this._getService('UltravisorAuthBeaconBridge');
					let tmpSecured = this._isSecuredMode();
					// SupportsUserManagement: derived from the auth beacon's
					// `UserManagement` tag advertised at registration
					// ('internal' or 'external').  Missing tag defaults to
					// 'internal' for back-compat.  Independent of the secured
					// flag — it tracks whether an auth-beacon is actually
					// connected to manage users against, so the UI hides admin
					// views when there is no beacon.
					let tmpAuthBeaconPresent = tmpBridge
						&& typeof tmpBridge.isAvailable === 'function'
						&& tmpBridge.isAvailable();
					let tmpSupportsUM = false;
					if (tmpAuthBeaconPresent && typeof tmpBridge.getAuthBeaconTags === 'function')
					{
						let tmpTags = tmpBridge.getAuthBeaconTags();
						let tmpTag = (tmpTags && tmpTags.UserManagement) || 'internal';
						tmpSupportsUM = (tmpTag === 'internal');
					}
					pResponse.send({
						Status: 'Running',
						ScheduleEntries: tmpHypervisor ? tmpHypervisor.getSchedule().length : 0,
						ScheduleRunning: tmpHypervisor ? tmpHypervisor._Running : false,
						AuthEnabled: !!tmpSecured,
						AuthMode: tmpSecured ? 'authenticated' : 'promiscuous',
						SupportsUserManagement: tmpSupportsUM
					});
					return fNext();
				}.bind(this)
			);

		this._OratorServer.get
			(
				'/stop',
				function (pRequest, pResponse, fNext)
				{
					this.log.info(`Ultravisor API Server: Received stop request via API; stopping server.`);
					let tmpHypervisor = this._getService('UltravisorHypervisor');
					if (tmpHypervisor)
					{
						tmpHypervisor.stopSchedule();
					}
					pResponse.send({ "Status": "STOPPING" });
					pResponse.end();
					return this._Orator.stopService(fNext);
				}.bind(this)
			);

		// --- Node Template CRUD ---
		this._OratorServer.get
			(
				'/NodeTemplate',
				function (pRequest, pResponse, fNext)
				{
					let tmpState = this._getService('UltravisorHypervisorState');
					tmpState.getNodeTemplateList(
						function (pError, pTemplates)
						{
							if (pError)
							{
								pResponse.send(500, { Error: pError.message });
								return fNext();
							}
							pResponse.send(pTemplates);
							return fNext();
						});
				}.bind(this)
			);

		this._OratorServer.get
			(
				'/NodeTemplate/:Hash',
				function (pRequest, pResponse, fNext)
				{
					let tmpState = this._getService('UltravisorHypervisorState');
					tmpState.getNodeTemplate(pRequest.params.Hash,
						function (pError, pTemplate)
						{
							if (pError)
							{
								pResponse.send(404, { Error: pError.message });
								return fNext();
							}
							pResponse.send(pTemplate);
							return fNext();
						});
				}.bind(this)
			);

		this._OratorServer.post
			(
				'/NodeTemplate',
				function (pRequest, pResponse, fNext)
				{
					let tmpState = this._getService('UltravisorHypervisorState');
					tmpState.updateNodeTemplate(pRequest.body,
						function (pError, pTemplate)
						{
							if (pError)
							{
								pResponse.send(400, { Error: pError.message });
								return fNext();
							}
							pResponse.send(pTemplate);
							return fNext();
						});
				}.bind(this)
			);

		this._OratorServer.put
			(
				'/NodeTemplate/:Hash',
				function (pRequest, pResponse, fNext)
				{
					let tmpTemplateData = pRequest.body || {};
					tmpTemplateData.Hash = pRequest.params.Hash;
					let tmpState = this._getService('UltravisorHypervisorState');
					tmpState.updateNodeTemplate(tmpTemplateData,
						function (pError, pTemplate)
						{
							if (pError)
							{
								pResponse.send(400, { Error: pError.message });
								return fNext();
							}
							pResponse.send(pTemplate);
							return fNext();
						});
				}.bind(this)
			);

		this._OratorServer.del
			(
				'/NodeTemplate/:Hash',
				function (pRequest, pResponse, fNext)
				{
					let tmpState = this._getService('UltravisorHypervisorState');
					tmpState.deleteNodeTemplate(pRequest.params.Hash,
						function (pError)
						{
							if (pError)
							{
								pResponse.send(404, { Error: pError.message });
								return fNext();
							}
							pResponse.send({ Status: 'Deleted', Hash: pRequest.params.Hash });
							return fNext();
						});
				}.bind(this)
			);

		// --- Operation CRUD ---
		this._OratorServer.get
			(
				'/Operation',
				function (pRequest, pResponse, fNext)
				{
					let tmpState = this._getService('UltravisorHypervisorState');
					tmpState.getOperationList(
						function (pError, pOperations)
						{
							if (pError)
							{
								pResponse.send(500, { Error: pError.message });
								return fNext();
							}
							pResponse.send(pOperations);
							return fNext();
						});
				}.bind(this)
			);

		this._OratorServer.get
			(
				'/Operation/:Hash',
				function (pRequest, pResponse, fNext)
				{
					let tmpState = this._getService('UltravisorHypervisorState');
					tmpState.getOperation(pRequest.params.Hash,
						function (pError, pOperation)
						{
							if (pError)
							{
								pResponse.send(404, { Error: pError.message });
								return fNext();
							}
							pResponse.send(pOperation);
							return fNext();
						});
				}.bind(this)
			);

		// --- Operation Audit ---
		// Static port-mapping audit across all registered operations.
		// Cross-references beacon-dispatch nodes' state connections and
		// Data keys against the beacon action catalog's SettingsSchema.
		this._OratorServer.get
			(
				'/OperationAudit',
				function (pRequest, pResponse, fNext)
				{
					let tmpAuditor = this._getService('UltravisorOperationAuditor');
					if (!tmpAuditor)
					{
						pResponse.send(503, { Error: 'UltravisorOperationAuditor service not available.' });
						return fNext();
					}
					tmpAuditor.auditAll(
						function (pError, pReport)
						{
							if (pError)
							{
								pResponse.send(500, { Error: pError.message });
								return fNext();
							}
							pResponse.send(pReport);
							return fNext();
						});
				}.bind(this)
			);

		this._OratorServer.get
			(
				'/OperationAudit/:Hash',
				function (pRequest, pResponse, fNext)
				{
					let tmpAuditor = this._getService('UltravisorOperationAuditor');
					if (!tmpAuditor)
					{
						pResponse.send(503, { Error: 'UltravisorOperationAuditor service not available.' });
						return fNext();
					}
					tmpAuditor.auditByHash(pRequest.params.Hash,
						function (pError, pResult)
						{
							if (pError)
							{
								pResponse.send(404, { Error: pError.message });
								return fNext();
							}
							pResponse.send(pResult);
							return fNext();
						});
				}.bind(this)
			);

		this._OratorServer.post
			(
				'/Operation',
				function (pRequest, pResponse, fNext)
				{
					let tmpState = this._getService('UltravisorHypervisorState');
					tmpState.updateOperation(pRequest.body,
						function (pError, pOperation)
						{
							if (pError)
							{
								pResponse.send(400, { Error: pError.message });
								return fNext();
							}
							pResponse.send(pOperation);
							return fNext();
						});
				}.bind(this)
			);

		this._OratorServer.put
			(
				'/Operation/:Hash',
				function (pRequest, pResponse, fNext)
				{
					let tmpOperationData = pRequest.body || {};
					tmpOperationData.Hash = pRequest.params.Hash;
					let tmpState = this._getService('UltravisorHypervisorState');
					tmpState.updateOperation(tmpOperationData,
						function (pError, pOperation)
						{
							if (pError)
							{
								pResponse.send(400, { Error: pError.message });
								return fNext();
							}
							pResponse.send(pOperation);
							return fNext();
						});
				}.bind(this)
			);

		this._OratorServer.del
			(
				'/Operation/:Hash',
				function (pRequest, pResponse, fNext)
				{
					let tmpState = this._getService('UltravisorHypervisorState');
					tmpState.deleteOperation(pRequest.params.Hash,
						function (pError)
						{
							if (pError)
							{
								pResponse.send(404, { Error: pError.message });
								return fNext();
							}
							pResponse.send({ Status: 'Deleted', Hash: pRequest.params.Hash });
							return fNext();
						});
				}.bind(this)
			);

		// --- Operation Execution ---
		this._OratorServer.get
			(
				'/Operation/:Hash/Execute',
				function (pRequest, pResponse, fNext)
				{
					let tmpState = this._getService('UltravisorHypervisorState');
					let tmpEngine = this._getService('UltravisorExecutionEngine');

					tmpState.getOperation(pRequest.params.Hash,
						function (pError, pOperation)
						{
							if (pError)
							{
								pResponse.send(404, { Error: pError.message });
								return fNext();
							}

							let tmpRunMode = (pRequest.query && pRequest.query.RunMode) || undefined;
							let tmpInitialState = tmpRunMode ? { RunMode: tmpRunMode } : {};

							tmpEngine.executeOperation(pOperation, tmpInitialState,
								function (pExecError, pContext)
								{
									if (pExecError)
									{
										pResponse.send(500, { Error: pExecError.message });
										return fNext();
									}
									pResponse.send({
										Status: pContext.Status,
										Hash: pContext.Hash,
										OperationHash: pContext.OperationHash,
										RunMode: pContext.RunMode,
										Output: pContext.Output,
										TaskOutputs: pContext.TaskOutputs,
										Log: pContext.Log,
										Errors: pContext.Errors,
										StartTime: pContext.StartTime,
										StopTime: pContext.StopTime,
										ElapsedMs: pContext.ElapsedMs,
										TaskManifests: pContext.TaskManifests,
										TimingSummary: pContext.TimingSummary,
										EventLog: pContext.EventLog,
										WaitingTasks: pContext.WaitingTasks
									});
									return fNext();
								});
						});
				}.bind(this)
			);

		// --- Async Operation Execution (returns immediately, client polls for progress) ---
		this._OratorServer.post
			(
				'/Operation/:Hash/Execute/Async',
				function (pRequest, pResponse, fNext)
				{
					let tmpAdmission = this._admissionGate(pRequest, pResponse, 'enqueue');
					if (!tmpAdmission.Admitted)
					{
						return fNext();
					}
					let tmpState = this._getService('UltravisorHypervisorState');
					let tmpEngine = this._getService('UltravisorExecutionEngine');

					tmpState.getOperation(pRequest.params.Hash,
						function (pError, pOperation)
						{
							if (pError)
							{
								pResponse.send(404, { Error: pError.message });
								return fNext();
							}

							let tmpBody = pRequest.body || {};
							let tmpRunMode = tmpBody.RunMode || (pRequest.query && pRequest.query.RunMode) || undefined;
							let tmpInitialState = tmpRunMode ? { RunMode: tmpRunMode } : {};

							tmpEngine.startOperationAsync(pOperation, tmpInitialState,
								function (pExecError, pContext)
								{
									if (pExecError)
									{
										pResponse.send(500, { Error: pExecError.message });
										return fNext();
									}
									pResponse.send({
										RunHash: pContext.Hash,
										Status: pContext.Status,
										OperationHash: pContext.OperationHash
									});
									return fNext();
								});
						});
				}.bind(this)
			);

		// --- Bulk Operation Execution (Phase 4 — Pillar 2) ---
		// Accept up to 256 (configurable cap) operation kicks in one
		// HTTP call.  Each entry calls the same startOperationAsync path
		// the single-row /Operation/:Hash/Execute/Async endpoint uses.
		// Per-row errors are reported alongside successes; a request-
		// level 4xx is reserved for malformed bodies.
		this._OratorServer.post
			(
				'/Operation/Execute/Batch',
				function (pRequest, pResponse, fNext)
				{
					let tmpAdmission = this._admissionGate(pRequest, pResponse, 'enqueue');
					if (!tmpAdmission.Admitted)
					{
						return fNext();
					}

					let tmpBody = pRequest.body || {};
					let tmpEntries = Array.isArray(tmpBody.Operations) ? tmpBody.Operations : null;
					if (!tmpEntries)
					{
						pResponse.send(400, { Error: '"Operations" array is required.' });
						return fNext();
					}
					let tmpCap = (this.options && this.options.MaxBatchSize) || 256;
					if (tmpEntries.length > tmpCap)
					{
						pResponse.send(400,
							{ Error: `Batch size ${tmpEntries.length} exceeds cap of ${tmpCap}.` });
						return fNext();
					}

					let tmpState = this._getService('UltravisorHypervisorState');
					let tmpEngine = this._getService('UltravisorExecutionEngine');
					let tmpRuns = new Array(tmpEntries.length);
					let tmpErrors = [];
					let tmpRem = tmpEntries.length;
					let tmpDone = false;
					let fSendOnce = () =>
					{
						if (tmpDone) return;
						tmpDone = true;
						let tmpFiltered = tmpRuns.filter((pV) => !!pV);
						pResponse.send({ Runs: tmpFiltered, Errors: tmpErrors });
						return fNext();
					};
					if (tmpEntries.length === 0) { return fSendOnce(); }

					for (let i = 0; i < tmpEntries.length; i++)
					{
						let tmpIdx = i;
						let tmpEntry = tmpEntries[i] || {};
						let tmpHash = tmpEntry.Hash || tmpEntry.OperationHash || '';
						if (!tmpHash)
						{
							tmpErrors.push({ Index: tmpIdx, Error: 'Hash is required.' });
							tmpRem--;
							if (tmpRem === 0) { fSendOnce(); }
							continue;
						}
						tmpState.getOperation(tmpHash, function (pErr, pOperation)
						{
							if (pErr)
							{
								tmpErrors.push({ Index: tmpIdx, Error: pErr.message });
								tmpRem--;
								if (tmpRem === 0) { fSendOnce(); }
								return;
							}
							let tmpInitialState = {};
							if (tmpEntry.RunMode) { tmpInitialState.RunMode = tmpEntry.RunMode; }
							if (tmpEntry.Settings && typeof tmpEntry.Settings === 'object')
							{
								tmpInitialState.OperationState = tmpEntry.Settings;
							}
							tmpEngine.startOperationAsync(pOperation, tmpInitialState,
								function (pExecError, pContext)
								{
									if (pExecError)
									{
										tmpErrors.push({ Index: tmpIdx, Error: pExecError.message });
									}
									else
									{
										tmpRuns[tmpIdx] = {
											RunHash:       pContext.Hash,
											OperationHash: pContext.OperationHash,
											Status:        pContext.Status
										};
									}
									tmpRem--;
									if (tmpRem === 0) { fSendOnce(); }
								});
						});
					}
				}.bind(this)
			);

		// --- Operation Trigger (parameter-seeded execution) ---
		// Beacons and clients trigger operations by hash with parameters
		// that seed the operation's initial state.  Sync mode blocks until
		// the run completes; async mode returns the RunHash immediately.
		this._OratorServer.post
			(
				'/Operation/:Hash/Trigger',
				function (pRequest, pResponse, fNext)
				{
					this.log.info(`[Trigger] POST /Operation/${pRequest.params.Hash}/Trigger received`);
					let tmpState = this._getService('UltravisorHypervisorState');
					let tmpEngine = this._getService('UltravisorExecutionEngine');
					let tmpManifest = this._getService('UltravisorExecutionManifest');

					tmpState.getOperation(pRequest.params.Hash,
						function (pError, pOperation)
						{
							if (pError)
							{
								this.log.warn(`[Trigger] Operation "${pRequest.params.Hash}" not found: ${pError.message}`);
								pResponse.send(404, { Error: pError.message });
								return fNext();
							}

							let tmpBody = pRequest.body || {};
							let tmpParameters = tmpBody.Parameters || {};
							let tmpAsync = tmpBody.Async === true;
							let tmpTimeoutMs = tmpBody.TimeoutMs || 600000;

							this.log.info(`[Trigger] Operation found: "${pOperation.Name || pOperation.Hash}" async=${tmpAsync} timeout=${tmpTimeoutMs}ms`);

							// Seed operation state from trigger parameters
							let tmpInitialState = {
								OperationState: tmpParameters
							};

							tmpEngine.startOperationAsync(pOperation, tmpInitialState,
								function (pExecError, pContext)
								{
									if (pExecError)
									{
										this.log.warn(`[Trigger] startOperationAsync failed: ${pExecError.message}`);
										pResponse.send(500, { Error: pExecError.message });
										return fNext();
									}

									this.log.info(`[Trigger] Operation started: run=${pContext.Hash} status=${pContext.Status}`);

									if (tmpAsync)
									{
										pResponse.send({
											RunHash: pContext.Hash,
											Status: pContext.Status,
											OperationHash: pContext.OperationHash
										});
										return fNext();
									}

									// Sync mode — disable socket timeout and wait for completion
									if (pRequest.connection)
									{
										pRequest.connection.setTimeout(0);
									}

									tmpManifest.waitForCompletion(pContext.Hash, tmpTimeoutMs,
										function (pWaitError, pCompletedContext)
										{
											if (pWaitError)
											{
												this.log.warn(`[Trigger] waitForCompletion failed: ${pWaitError.message}`);
												pResponse.send(504, { Error: pWaitError.message });
												return fNext();
											}

											this.log.info(`[Trigger] Run completed: run=${pCompletedContext.Hash} status=${pCompletedContext.Status} elapsed=${pCompletedContext.ElapsedMs}ms errors=${JSON.stringify(pCompletedContext.Errors || [])}`);
											if (pCompletedContext.Log && pCompletedContext.Log.length > 0)
											{
												this.log.info(`[Trigger] Run log: ${JSON.stringify(pCompletedContext.Log)}`);
											}

											// Check if any task output has a StagingFilePath
											// for binary streaming (from the send-result card).
											let tmpStagingFilePath = null;
											let tmpTaskOutputs = pCompletedContext.TaskOutputs || {};
											let tmpNodeKeys = Object.keys(tmpTaskOutputs);
											for (let k = 0; k < tmpNodeKeys.length; k++)
											{
												let tmpNodeOut = tmpTaskOutputs[tmpNodeKeys[k]];
												if (tmpNodeOut && tmpNodeOut.StagingFilePath)
												{
													tmpStagingFilePath = tmpNodeOut.StagingFilePath;
													break;
												}
											}

											this.log.info(`[Trigger] StagingFilePath=${tmpStagingFilePath || '(none)'} taskOutputNodes=[${tmpNodeKeys.join(',')}]`);

											// If a result file exists, stream it as binary
											if (tmpStagingFilePath && pCompletedContext.Status === 'Complete'
												&& require('fs').existsSync(tmpStagingFilePath))
											{
												this.log.info(`[Trigger] Streaming binary result from ${tmpStagingFilePath}`);
												// Put metadata in headers so the caller
												// doesn't lose visibility into the run
												pResponse.setHeader('X-Run-Hash', pCompletedContext.Hash);
												pResponse.setHeader('X-Status', pCompletedContext.Status);
												pResponse.setHeader('X-Elapsed-Ms', String(pCompletedContext.ElapsedMs || 0));
												pResponse.setHeader('Content-Type', 'application/octet-stream');

												let tmpReadStream = require('fs').createReadStream(tmpStagingFilePath);
												tmpReadStream.pipe(pResponse);
												tmpReadStream.on('end', function ()
												{
													return fNext();
												});
												tmpReadStream.on('error', function (pStreamError)
												{
													pResponse.send(500, { Error: 'Failed to stream result: ' + pStreamError.message });
													return fNext();
												});
												return;
											}

											// No binary result — return JSON metadata
											pResponse.send({
												Success: pCompletedContext.Status === 'Complete',
												RunHash: pCompletedContext.Hash,
												Status: pCompletedContext.Status,
												OperationState: pCompletedContext.OperationState,
												TaskOutputs: pCompletedContext.TaskOutputs,
												Output: pCompletedContext.Output,
												Errors: pCompletedContext.Errors,
												Log: pCompletedContext.Log,
												ElapsedMs: pCompletedContext.ElapsedMs
											});
											return fNext();
										}.bind(this));
								}.bind(this));
						}.bind(this));
				}.bind(this)
			);

		// --- Task Types ---
		this._OratorServer.get
			(
				'/TaskType',
				function (pRequest, pResponse, fNext)
				{
					let tmpRegistry = this._getService('UltravisorTaskTypeRegistry');
					if (tmpRegistry)
					{
						pResponse.send(tmpRegistry.listDefinitions());
					}
					else
					{
						pResponse.send([]);
					}
					return fNext();
				}.bind(this)
			);

		// --- Schedule ---
		this._OratorServer.get
			(
				'/Schedule',
				function (pRequest, pResponse, fNext)
				{
					let tmpHypervisor = this._getService('UltravisorHypervisor');
					pResponse.send(tmpHypervisor ? tmpHypervisor.getSchedule() : []);
					return fNext();
				}.bind(this)
			);

		this._OratorServer.post
			(
				'/Schedule/Operation',
				function (pRequest, pResponse, fNext)
				{
					let tmpBody = pRequest.body || {};
					let tmpHypervisor = this._getService('UltravisorHypervisor');

					tmpHypervisor.scheduleOperation(tmpBody.Hash, tmpBody.ScheduleType, tmpBody.Parameters,
						function (pError, pEntry)
						{
							if (pError)
							{
								pResponse.send(400, { Error: pError.message });
								return fNext();
							}
							pResponse.send(pEntry);
							return fNext();
						});
				}.bind(this)
			);

		this._OratorServer.del
			(
				'/Schedule/:GUID',
				function (pRequest, pResponse, fNext)
				{
					let tmpHypervisor = this._getService('UltravisorHypervisor');
					tmpHypervisor.removeScheduleEntry(pRequest.params.GUID,
						function (pError, pResult)
						{
							if (pError)
							{
								pResponse.send(404, { Error: pError.message });
								return fNext();
							}
							pResponse.send({ Status: 'Deleted', GUID: pRequest.params.GUID });
							return fNext();
						});
				}.bind(this)
			);

		this._OratorServer.get
			(
				'/Schedule/Start',
				function (pRequest, pResponse, fNext)
				{
					let tmpHypervisor = this._getService('UltravisorHypervisor');
					tmpHypervisor.startSchedule(
						function ()
						{
							pResponse.send({ Status: 'Schedule Started' });
							return fNext();
						});
				}.bind(this)
			);

		this._OratorServer.get
			(
				'/Schedule/Start/:GUID',
				function (pRequest, pResponse, fNext)
				{
					let tmpHypervisor = this._getService('UltravisorHypervisor');
					tmpHypervisor.startScheduleEntry(pRequest.params.GUID,
						function (pError, pEntry)
						{
							if (pError)
							{
								pResponse.send(404, { Error: pError.message });
								return fNext();
							}
							pResponse.send({ Status: 'Entry Started', Entry: pEntry });
							return fNext();
						});
				}.bind(this)
			);

		this._OratorServer.get
			(
				'/Schedule/Stop',
				function (pRequest, pResponse, fNext)
				{
					let tmpHypervisor = this._getService('UltravisorHypervisor');
					tmpHypervisor.stopSchedule(
						function ()
						{
							pResponse.send({ Status: 'Schedule Stopped' });
							return fNext();
						});
				}.bind(this)
			);

		this._OratorServer.get
			(
				'/Schedule/Stop/:GUID',
				function (pRequest, pResponse, fNext)
				{
					let tmpHypervisor = this._getService('UltravisorHypervisor');
					tmpHypervisor.stopScheduleEntry(pRequest.params.GUID,
						function (pError, pEntry)
						{
							if (pError)
							{
								pResponse.send(404, { Error: pError.message });
								return fNext();
							}
							pResponse.send({ Status: 'Entry Stopped', Entry: pEntry });
							return fNext();
						});
				}.bind(this)
			);

		// --- Manifests ---
		// Reads merge two sources:
		//   - Live runs from the in-process UltravisorExecutionManifest
		//     service (in-memory, includes still-running operations).
		//   - Historical runs from the ManifestStore bridge (beacon when
		//     connected, on-disk fallback otherwise).
		// Dedup by Hash; live wins so an in-flight run doesn't get
		// replaced by a stale persisted snapshot.
		this._OratorServer.get
			(
				'/Manifest',
				function (pRequest, pResponse, fNext)
				{
					// Phase 4 — Pillar 2: when ?hashes=a,b,c is present,
					// fan in to the same per-hash read path the single-row
					// /Manifest/:RunHash endpoint uses and return
					// { Manifests, NotFound }.  Without ?hashes, the
					// historical "list everything" behavior stays intact.
					let tmpQuery = _parseQueryString(pRequest.url || '');
					if (tmpQuery && tmpQuery.hashes)
					{
						let tmpHashes = tmpQuery.hashes
							.split(',')
							.map((pH) => pH.trim())
							.filter((pH) => pH.length > 0);
						return this._handleManifestBatchRead(tmpHashes, pResponse, fNext);
					}
					let tmpManifest = this._getService('UltravisorExecutionManifest');
					let tmpBridge = this._getService('UltravisorManifestStoreBridge');
					let tmpLiveRuns = tmpManifest ? (tmpManifest.listRuns() || []) : [];
					if (!tmpBridge)
					{
						pResponse.send(tmpLiveRuns);
						return fNext();
					}
					tmpBridge.listManifests({}).then((pHist) =>
					{
						let tmpHist = (pHist && pHist.Manifests) || [];
						let tmpSeen = new Set();
						let tmpOut = [];
						for (let i = 0; i < tmpLiveRuns.length; i++)
						{
							tmpSeen.add(tmpLiveRuns[i].Hash);
							tmpOut.push(tmpLiveRuns[i]);
						}
						for (let i = 0; i < tmpHist.length; i++)
						{
							if (!tmpSeen.has(tmpHist[i].Hash))
							{
								tmpOut.push(tmpHist[i]);
							}
						}
						pResponse.send(tmpOut);
						return fNext();
					}).catch(() =>
					{
						// Bridge failed — return whatever live data we have.
						pResponse.send(tmpLiveRuns);
						return fNext();
					});
				}.bind(this)
			);

		// --- Bulk Manifest Read (Phase 4 — Pillar 2) ---
		// POST counterpart to GET /Manifest?hashes=...  The query-string
		// form is convenient for shell + curl callers; the POST form
		// avoids URL length caps for very long hash lists (browsers and
		// proxies vary, but ~2K is the practical wall).
		this._OratorServer.post
			(
				'/Manifest/Batch',
				function (pRequest, pResponse, fNext)
				{
					let tmpBody = pRequest.body || {};
					let tmpHashes = Array.isArray(tmpBody.Hashes) ? tmpBody.Hashes : null;
					if (!tmpHashes)
					{
						pResponse.send(400, { Error: '"Hashes" array is required.' });
						return fNext();
					}
					let tmpCap = (this.options && this.options.MaxBatchSize) || 256;
					if (tmpHashes.length > tmpCap)
					{
						pResponse.send(400,
							{ Error: `Batch size ${tmpHashes.length} exceeds cap of ${tmpCap}.` });
						return fNext();
					}
					return this._handleManifestBatchRead(tmpHashes, pResponse, fNext);
				}.bind(this)
			);

		this._OratorServer.get
			(
				'/Manifest/:RunHash',
				function (pRequest, pResponse, fNext)
				{
					let tmpHash = pRequest.params.RunHash;
					// Default ships TaskOutputs with ref shapes inline. The
					// `?inline=outputs` flag follows refs to materialized
					// values for UIs that need to see the full payload —
					// this is the rare case (e.g. raw inspection in the
					// manifest viewer) and bypasses the OOM guard, so
					// callers should know what they're asking for.
					let tmpQuery = _parseQueryString(pRequest.url);
					let tmpInlineOutputs = (tmpQuery.inline === 'outputs');
					let tmpManifest = this._getService('UltravisorExecutionManifest');
					let tmpRun = tmpManifest ? tmpManifest.getRun(tmpHash) : null;
					if (tmpRun)
					{
						pResponse.send(_inlineIfRequested(_cleanManifestForWire(tmpRun), tmpRun.StagingPath, tmpInlineOutputs, this.log));
						return fNext();
					}
					// Not in memory — try the bridge (beacon-backed history).
					let tmpBridge = this._getService('UltravisorManifestStoreBridge');
					if (!tmpBridge)
					{
						pResponse.send(404, { Error: `Manifest ${tmpHash} not found.` });
						return fNext();
					}
					tmpBridge.getManifest(tmpHash).then((pResult) =>
					{
						if (pResult && pResult.Success && pResult.Manifest)
						{
							let tmpClean = _cleanManifestForWire(pResult.Manifest);
							pResponse.send(_inlineIfRequested(tmpClean, pResult.Manifest.StagingPath, tmpInlineOutputs, this.log));
						}
						else
						{
							pResponse.send(404, { Error: `Manifest ${tmpHash} not found.` });
						}
						return fNext();
					}).catch((pErr) =>
					{
						pResponse.send(500, { Error: 'Bridge read failed: ' + (pErr && pErr.message) });
						return fNext();
					});
				}.bind(this)
			);

		// --- Abandon runs ---
		this._OratorServer.post
			(
				'/Manifest/:RunHash/Abandon',
				function (pRequest, pResponse, fNext)
				{
					let tmpManifest = this._getService('UltravisorExecutionManifest');
					if (!tmpManifest)
					{
						pResponse.send(500, { Error: 'Manifest service not available.' });
						return fNext();
					}

					let tmpResult = tmpManifest.abandonRun(pRequest.params.RunHash);
					if (tmpResult)
					{
						pResponse.send({ Status: tmpResult.Status, Hash: tmpResult.Hash });
					}
					else
					{
						pResponse.send(404, { Error: `Run ${pRequest.params.RunHash} not found.` });
					}
					return fNext();
				}.bind(this)
			);

		this._OratorServer.post
			(
				'/Manifest/AbandonStale',
				function (pRequest, pResponse, fNext)
				{
					let tmpManifest = this._getService('UltravisorExecutionManifest');
					if (!tmpManifest)
					{
						pResponse.send(500, { Error: 'Manifest service not available.' });
						return fNext();
					}

					let tmpCount = tmpManifest.abandonStaleRuns();
					pResponse.send({ AbandonedCount: tmpCount });
					return fNext();
				}.bind(this)
			);

		// --- Pending Inputs ---
		this._OratorServer.get
			(
				'/PendingInput',
				function (pRequest, pResponse, fNext)
				{
					let tmpManifest = this._getService('UltravisorExecutionManifest');
					if (!tmpManifest)
					{
						pResponse.send([]);
						return fNext();
					}

					let tmpRuns = tmpManifest.listRuns();
					let tmpPending = [];

					for (let i = 0; i < tmpRuns.length; i++)
					{
						if (libStatus.isWaiting(tmpRuns[i].Status))
						{
							let tmpFullRun = tmpManifest.getRun(tmpRuns[i].Hash);
							if (tmpFullRun)
							{
								tmpPending.push({
									RunHash: tmpFullRun.Hash,
									OperationHash: tmpFullRun.OperationHash,
									OperationName: tmpFullRun.OperationName,
									StartTime: tmpFullRun.StartTime,
									WaitingTasks: tmpFullRun.WaitingTasks
								});
							}
						}
					}

					pResponse.send(tmpPending);
					return fNext();
				}.bind(this)
			);

		this._OratorServer.post
			(
				'/PendingInput/:RunHash',
				function (pRequest, pResponse, fNext)
				{
					let tmpBody = pRequest.body || {};
					let tmpEngine = this._getService('UltravisorExecutionEngine');
					let tmpRunHash = pRequest.params.RunHash;

					if (!tmpBody.NodeHash)
					{
						pResponse.send(400, { Error: 'NodeHash is required.' });
						return fNext();
					}

					tmpEngine.resumeOperation(tmpRunHash, tmpBody.NodeHash, tmpBody.Value,
						function (pError, pContext)
						{
							if (pError)
							{
								pResponse.send(400, { Error: pError.message });
								return fNext();
							}
							pResponse.send({
								Status: pContext.Status,
								Hash: pContext.Hash,
								TaskOutputs: pContext.TaskOutputs,
								Log: pContext.Log,
								Errors: pContext.Errors,
								WaitingTasks: pContext.WaitingTasks
							});
							return fNext();
						});
				}.bind(this)
			);

		// --- Force Error on a waiting task ---
		this._OratorServer.post
			(
				'/PendingInput/:RunHash/ForceError',
				function (pRequest, pResponse, fNext)
				{
					let tmpBody = pRequest.body || {};
					let tmpEngine = this._getService('UltravisorExecutionEngine');
					let tmpRunHash = pRequest.params.RunHash;

					if (!tmpBody.NodeHash)
					{
						pResponse.send(400, { Error: 'NodeHash is required.' });
						return fNext();
					}

					tmpEngine.forceErrorOnWaitingTask(tmpRunHash, tmpBody.NodeHash,
						function (pError, pContext)
						{
							if (pError)
							{
								pResponse.send(400, { Error: pError.message });
								return fNext();
							}
							pResponse.send({
								Status: pContext.Status,
								Hash: pContext.Hash,
								TaskOutputs: pContext.TaskOutputs,
								Log: pContext.Log,
								Errors: pContext.Errors
							});
							return fNext();
						});
				}.bind(this)
			);

		// --- Retry from checkpoint ---
		// Re-dispatches the failed node in a completed/errored operation.
		// All prior node outputs are preserved; only the failed node re-runs.
		this._OratorServer.post
			(
				'/Operation/:RunHash/Retry',
				function (pRequest, pResponse, fNext)
				{
					let tmpBody = pRequest.body || {};
					let tmpEngine = this._getService('UltravisorExecutionEngine');
					let tmpRunHash = pRequest.params.RunHash;

					tmpEngine.retryFromCheckpoint(tmpRunHash,
						{
							NodeHash: tmpBody.NodeHash || null,
							SettingsOverrides: tmpBody.SettingsOverrides || {}
						},
						function (pError, pContext)
						{
							if (pError)
							{
								pResponse.send(400, { Error: pError.message });
								return fNext();
							}
							pResponse.send({
								Success: true,
								Status: pContext.Status,
								Hash: pContext.Hash,
								RetryNode: tmpBody.NodeHash || '(auto-detected)',
								WaitingTasks: Object.keys(pContext.WaitingTasks || {})
							});
							return fNext();
						});
				}.bind(this)
			);

		// --- Operation Resume (for value-input tasks) ---
		this._OratorServer.post
			(
				'/Operation/Resume',
				function (pRequest, pResponse, fNext)
				{
					let tmpBody = pRequest.body || {};
					let tmpEngine = this._getService('UltravisorExecutionEngine');

					if (!tmpBody.RunHash || !tmpBody.NodeHash)
					{
						pResponse.send(400, { Error: 'RunHash and NodeHash are required.' });
						return fNext();
					}

					tmpEngine.resumeOperation(tmpBody.RunHash, tmpBody.NodeHash, tmpBody.Value,
						function (pError, pContext)
						{
							if (pError)
							{
								pResponse.send(400, { Error: pError.message });
								return fNext();
							}
							pResponse.send({
								Status: pContext.Status,
								Hash: pContext.Hash,
								TaskOutputs: pContext.TaskOutputs,
								Log: pContext.Log,
								Errors: pContext.Errors,
								WaitingTasks: pContext.WaitingTasks
							});
							return fNext();
						});
				}.bind(this)
			);

		// --- Operation Library ---
		this._OratorServer.get
			(
				'/OperationLibrary',
				function (pRequest, pResponse, fNext)
				{
					let tmpLibraryPath = this.fable?.ProgramConfiguration?.UltravisorOperationLibraryPath;
					if (!tmpLibraryPath)
					{
						pResponse.send([]);
						return fNext();
					}

					let tmpResolvedPath = libPath.resolve(process.cwd(), tmpLibraryPath);

					let tmpFiles;
					try
					{
						tmpFiles = libFS.readdirSync(tmpResolvedPath);
					}
					catch (pError)
					{
						this.log.warn(`OperationLibrary: could not read directory [${tmpResolvedPath}]: ${pError.message}`);
						pResponse.send([]);
						return fNext();
					}

					let tmpLibraryItems = [];

					for (let i = 0; i < tmpFiles.length; i++)
					{
						let tmpFileName = tmpFiles[i];
						if (!tmpFileName.endsWith('.json'))
						{
							continue;
						}

						try
						{
							let tmpFilePath = libPath.join(tmpResolvedPath, tmpFileName);
							let tmpContent = libFS.readFileSync(tmpFilePath, 'utf8');
							let tmpOperation = JSON.parse(tmpContent);

							tmpLibraryItems.push({
								FileName: tmpFileName,
								Name: tmpOperation.Name || tmpFileName,
								Description: tmpOperation.Description || '',
								Tags: tmpOperation.Tags || [],
								Author: tmpOperation.Author || '',
								Version: tmpOperation.Version || '',
								NodeCount: (tmpOperation.Graph && tmpOperation.Graph.Nodes) ? tmpOperation.Graph.Nodes.length : 0
							});
						}
						catch (pError)
						{
							this.log.warn(`OperationLibrary: could not parse [${tmpFileName}]: ${pError.message}`);
						}
					}

					tmpLibraryItems.sort(
						function (a, b)
						{
							return a.Name.localeCompare(b.Name);
						});

					pResponse.send(tmpLibraryItems);
					return fNext();
				}.bind(this)
			);

		this._OratorServer.get
			(
				'/OperationLibrary/:FileName',
				function (pRequest, pResponse, fNext)
				{
					let tmpFileName = pRequest.params.FileName;

					// Security: prevent directory traversal
					if (!tmpFileName || !tmpFileName.endsWith('.json') ||
						tmpFileName.indexOf('/') >= 0 || tmpFileName.indexOf('\\') >= 0 ||
						tmpFileName.indexOf('..') >= 0)
					{
						pResponse.send(400, { Error: 'Invalid file name.' });
						return fNext();
					}

					let tmpLibraryPath = this.fable?.ProgramConfiguration?.UltravisorOperationLibraryPath;
					if (!tmpLibraryPath)
					{
						pResponse.send(404, { Error: 'Operation library not configured.' });
						return fNext();
					}

					let tmpResolvedPath = libPath.resolve(process.cwd(), tmpLibraryPath);
					let tmpFilePath = libPath.join(tmpResolvedPath, tmpFileName);

					try
					{
						let tmpContent = libFS.readFileSync(tmpFilePath, 'utf8');
						let tmpOperation = JSON.parse(tmpContent);
						pResponse.send(tmpOperation);
					}
					catch (pError)
					{
						pResponse.send(404, { Error: `Library operation [${tmpFileName}] not found.` });
					}
					return fNext();
				}.bind(this)
			);

		// --- Operation Export ---
		this._OratorServer.get
			(
				'/Operation/:Hash/Export',
				function (pRequest, pResponse, fNext)
				{
					let tmpState = this._getService('UltravisorHypervisorState');
					tmpState.getOperation(pRequest.params.Hash,
						function (pError, pOperation)
						{
							if (pError)
							{
								pResponse.send(404, { Error: pError.message });
								return fNext();
							}

							let tmpExport = {
								Hash: pOperation.Hash,
								Name: pOperation.Name || '',
								Description: pOperation.Description || '',
								Graph: pOperation.Graph || { Nodes: [], Connections: [], ViewState: {} },
								SavedLayouts: pOperation.SavedLayouts || [],
								InitialGlobalState: pOperation.InitialGlobalState || {},
								InitialOperationState: pOperation.InitialOperationState || {},
								ExportedAt: new Date().toISOString()
							};

							pResponse.send(tmpExport);
							return fNext();
						});
				}.bind(this)
			);

		// ===================================================================
		// Beacon Worker Endpoints
		// ===================================================================

		// --- Beacon Registration ---
		this._OratorServer.post
			(
				'/Beacon/Register',
				this._handleBeaconHTTPRegister.bind(this)
			);
		// Logs the effective UltravisorHTTPBeaconAdmission once, when the key is set.
		this._httpBeaconAdmissionMode();

		// --- List Beacons (no auth – management UI) ---
		this._OratorServer.get
			(
				'/Beacon',
				function (pRequest, pResponse, fNext)
				{
					let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
					if (!tmpCoordinator)
					{
						pResponse.send([]);
						return fNext();
					}

					pResponse.send(tmpCoordinator.listBeacons());
					return fNext();
				}.bind(this)
			);

		// --- Beacon Reachability Matrix (no auth – management UI) ---
		// Response shape (envelope; clients MUST handle both):
		//   Legacy clients: a bare array of matrix entries
		//   Phase-2 clients: { Matrix, Beacons, Hub } where
		//     Beacons[i] = { BeaconID, Name, Status, HasListener,
		//                    WSConnected, BindAddresses, HostID }
		//     Hub       = { HostID, Name } — the synthesized "UV" node
		// We always emit the envelope; the view treats a bare-array
		// response as Matrix-only for one minor version of overlap.
		this._OratorServer.get
			(
				'/Beacon/Reachability',
				function (pRequest, pResponse, fNext)
				{
					let tmpReachability = this._getService('UltravisorBeaconReachability');
					if (!tmpReachability)
					{
						pResponse.send({ Matrix: [], Beacons: [], Hub: null });
						return fNext();
					}
					let tmpHubID = (this.fable.settings && this.fable.settings.UltravisorHubInstanceID) || 'ultravisor';
					pResponse.send(
					{
						Matrix:  tmpReachability.getMatrix(),
						Beacons: tmpReachability.getBeaconConnectivity(this),
						Hub:
						{
							HostID: tmpHubID,
							Name:   'Ultravisor'
						}
					});
					return fNext();
				}.bind(this)
			);

		// --- Probe Beacon Reachability (no auth – management UI) ---
		this._OratorServer.post
			(
				'/Beacon/Reachability/Probe',
				function (pRequest, pResponse, fNext)
				{
					let tmpReachability = this._getService('UltravisorBeaconReachability');
					if (!tmpReachability)
					{
						pResponse.send(500, { Error: 'BeaconReachability service not available.' });
						return fNext();
					}

					tmpReachability.probeAllPairs(function (pError, pMatrix)
					{
						if (pError)
						{
							pResponse.send(500, { Error: pError.message });
							return fNext();
						}
						let tmpHubID = (this.fable.settings && this.fable.settings.UltravisorHubInstanceID) || 'ultravisor';
						pResponse.send(
						{
							Matrix:  pMatrix,
							Beacons: tmpReachability.getBeaconConnectivity(this),
							Hub:     { HostID: tmpHubID, Name: 'Ultravisor' }
						});
						return fNext();
					}.bind(this));
				}.bind(this)
			);

		// --- List Work Items (no auth – management UI) ---
		this._OratorServer.get
			(
				'/Beacon/Work',
				function (pRequest, pResponse, fNext)
				{
					let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
					if (!tmpCoordinator)
					{
						pResponse.send([]);
						return fNext();
					}

					pResponse.send(this._redactAuthWorkItems(tmpCoordinator.listWorkItems()));
					return fNext();
				}.bind(this)
			);

		// --- List Affinity Bindings (no auth – management UI) ---
		this._OratorServer.get
			(
				'/Beacon/Affinity',
				function (pRequest, pResponse, fNext)
				{
					let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
					if (!tmpCoordinator)
					{
						pResponse.send([]);
						return fNext();
					}

					pResponse.send(tmpCoordinator.listAffinityBindings());
					return fNext();
				}.bind(this)
			);

		// --- Get Specific Beacon (no auth – management UI) ---
		this._OratorServer.get
			(
				'/Beacon/:BeaconID',
				function (pRequest, pResponse, fNext)
				{
					let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
					if (!tmpCoordinator)
					{
						pResponse.send(404, { Error: 'BeaconCoordinator service not available.' });
						return fNext();
					}

					let tmpBeacon = tmpCoordinator.getBeacon(pRequest.params.BeaconID);
					if (!tmpBeacon)
					{
						pResponse.send(404, { Error: `Beacon [${pRequest.params.BeaconID}] not found.` });
						return fNext();
					}

					pResponse.send(tmpBeacon);
					return fNext();
				}.bind(this)
			);

		// --- Deregister Beacon (no auth – management UI) ---
		this._OratorServer.del
			(
				'/Beacon/:BeaconID',
				function (pRequest, pResponse, fNext)
				{
					let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
					if (!tmpCoordinator)
					{
						pResponse.send(500, { Error: 'BeaconCoordinator service not available.' });
						return fNext();
					}

					let tmpRemoved = tmpCoordinator.deregisterBeacon(pRequest.params.BeaconID);
					if (!tmpRemoved)
					{
						pResponse.send(404, { Error: `Beacon [${pRequest.params.BeaconID}] not found.` });
						return fNext();
					}

					let tmpObsDel = this._getService('UltravisorObserver');
					if (tmpObsDel)
					{
						try { tmpObsDel.onBeaconDeregistered(pRequest.params.BeaconID); }
						catch (pErr) { /* best effort */ }
					}

					pResponse.send({ Status: 'Deregistered', BeaconID: pRequest.params.BeaconID });
					return fNext();
				}.bind(this)
			);

		// --- Beacon Heartbeat ---
		this._OratorServer.post
			(
				'/Beacon/:BeaconID/Heartbeat',
				function (pRequest, pResponse, fNext)
				{
					let tmpSession = this._requireSession(pRequest, pResponse, fNext);
					if (!tmpSession) { return; }

					let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
					if (!tmpCoordinator)
					{
						pResponse.send(500, { Error: 'BeaconCoordinator service not available.' });
						return fNext();
					}

					let tmpBeacon = tmpCoordinator.heartbeat(pRequest.params.BeaconID);
					if (!tmpBeacon)
					{
						pResponse.send(404, { Error: `Beacon [${pRequest.params.BeaconID}] not found.` });
						return fNext();
					}

					// WI #466: the heartbeat is the ONLY round-trip a beacon at MaxConcurrent reliably makes --
					// _poll() returns early when it is full, and an action that reports no progress never posts
					// one. So this is the channel that makes cancel work without a WebSocket.
					pResponse.send(Object.assign({}, tmpBeacon,
						{ Cancels: tmpCoordinator.pendingCancelsForBeacon(pRequest.params.BeaconID) }));
					return fNext();
				}.bind(this)
			);

		// --- Poll for Work ---
		this._OratorServer.post
			(
				'/Beacon/Work/Poll',
				function (pRequest, pResponse, fNext)
				{
					let tmpSession = this._requireSession(pRequest, pResponse, fNext);
					if (!tmpSession) { return; }

					let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
					if (!tmpCoordinator)
					{
						pResponse.send(500, { Error: 'BeaconCoordinator service not available.' });
						return fNext();
					}

					let tmpBody = pRequest.body || {};
					if (!tmpBody.BeaconID)
					{
						pResponse.send(400, { Error: 'BeaconID is required.' });
						return fNext();
					}

					let tmpWorkItem = tmpCoordinator.pollForWork(tmpBody.BeaconID);
					if (tmpWorkItem)
					{
						this.log.info(`[Coordinator] Poll: beacon=${tmpBody.BeaconID} claimed work=${tmpWorkItem.WorkItemHash} capability=${tmpWorkItem.Capability} action=${tmpWorkItem.Action}`);
					}
					// WI #466: also carried here. This only helps a beacon with spare capacity, since a full one
					// returns before it ever polls, but it costs nothing and shortens the window when it does.
					pResponse.send({ WorkItem: tmpWorkItem, Cancels: tmpCoordinator.pendingCancelsForBeacon(tmpBody.BeaconID) });
					return fNext();
				}.bind(this)
			);

		// --- Complete Work Item ---
		this._OratorServer.post
			(
				'/Beacon/Work/:WorkItemHash/Complete',
				function (pRequest, pResponse, fNext)
				{
					let tmpSession = this._requireSession(pRequest, pResponse, fNext);
					if (!tmpSession) { return; }

					let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
					if (!tmpCoordinator)
					{
						pResponse.send(500, { Error: 'BeaconCoordinator service not available.' });
						return fNext();
					}

					let tmpBody = pRequest.body || {};
					// Polling beacons have no persistent connection to take
					// an identity from, so these are self-reported. They
					// still catch the case that matters here: a superseded
					// attempt reporting in after the hub moved on.
					tmpCoordinator.completeWorkItem(pRequest.params.WorkItemHash,
						{
							Outputs: tmpBody.Outputs || {},
							Log: tmpBody.Log || [],
							ReportingBeaconID: tmpBody.BeaconID || null,
							AttemptNumber: tmpBody.AttemptNumber || null
						},
						function (pError)
						{
							if (pError)
							{
								pResponse.send(400, { Error: pError.message });
								return fNext();
							}

							pResponse.send({ Status: 'Completed', WorkItemHash: pRequest.params.WorkItemHash });
							return fNext();
						});
				}.bind(this)
			);

		// --- Bulk Complete (Phase 4 — Pillar 2) ---
		// Polling-mode beacons that pulled N work items via /Beacon/Work/Poll
		// report N completions in one HTTP call.  Each entry mirrors the
		// single-completion shape: { WorkItemHash, Outputs, Log }.
		this._OratorServer.post
			(
				'/Beacon/Work/Complete/Batch',
				function (pRequest, pResponse, fNext)
				{
					let tmpSession = this._requireSession(pRequest, pResponse, fNext);
					if (!tmpSession) { return; }

					let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
					if (!tmpCoordinator)
					{
						pResponse.send(500, { Error: 'BeaconCoordinator service not available.' });
						return fNext();
					}

					let tmpBody = pRequest.body || {};
					let tmpEntries = Array.isArray(tmpBody.Items) ? tmpBody.Items
						: (Array.isArray(tmpBody.Completions) ? tmpBody.Completions : null);
					if (!tmpEntries)
					{
						pResponse.send(400, { Error: '"Items" array is required.' });
						return fNext();
					}
					let tmpCap = (this.options && this.options.MaxBatchSize) || 256;
					if (tmpEntries.length > tmpCap)
					{
						pResponse.send(400,
							{ Error: `Batch size ${tmpEntries.length} exceeds cap of ${tmpCap}.` });
						return fNext();
					}
					let tmpResults = new Array(tmpEntries.length);
					let tmpErrors = [];
					let tmpRem = tmpEntries.length;
					let tmpDone = false;
					let fSendOnce = () =>
					{
						if (tmpDone) return;
						tmpDone = true;
						let tmpFiltered = tmpResults.filter((pV) => !!pV);
						pResponse.send({ Items: tmpFiltered, Errors: tmpErrors });
						return fNext();
					};
					if (tmpEntries.length === 0) { return fSendOnce(); }
					for (let i = 0; i < tmpEntries.length; i++)
					{
						let tmpIdx = i;
						let tmpEntry = tmpEntries[i] || {};
						let tmpHash = tmpEntry.WorkItemHash || '';
						if (!tmpHash)
						{
							tmpErrors.push({ Index: tmpIdx, Error: 'WorkItemHash is required.' });
							tmpRem--;
							if (tmpRem === 0) { fSendOnce(); }
							continue;
						}
						tmpCoordinator.completeWorkItem(tmpHash,
							{ Outputs: tmpEntry.Outputs || {}, Log: tmpEntry.Log || [] },
							function (pErr)
							{
								if (pErr)
								{
									tmpErrors.push({ Index: tmpIdx, Error: pErr.message });
								}
								else
								{
									tmpResults[tmpIdx] = { WorkItemHash: tmpHash, Status: 'Completed' };
								}
								tmpRem--;
								if (tmpRem === 0) { fSendOnce(); }
							});
					}
				}.bind(this)
			);

		// --- Bulk Progress (Phase 4 — Pillar 2) ---
		// Same shape, for in-flight progress reports.  Polling beacons
		// batch their heartbeats this way to avoid per-item HTTP fanout.
		this._OratorServer.post
			(
				'/Beacon/Work/Progress/Batch',
				function (pRequest, pResponse, fNext)
				{
					let tmpSession = this._requireSession(pRequest, pResponse, fNext);
					if (!tmpSession) { return; }

					let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
					if (!tmpCoordinator)
					{
						pResponse.send(500, { Error: 'BeaconCoordinator service not available.' });
						return fNext();
					}

					let tmpBody = pRequest.body || {};
					let tmpEntries = Array.isArray(tmpBody.Items) ? tmpBody.Items
						: (Array.isArray(tmpBody.Progress) ? tmpBody.Progress : null);
					if (!tmpEntries)
					{
						pResponse.send(400, { Error: '"Items" array is required.' });
						return fNext();
					}
					let tmpCap = (this.options && this.options.MaxBatchSize) || 256;
					if (tmpEntries.length > tmpCap)
					{
						pResponse.send(400,
							{ Error: `Batch size ${tmpEntries.length} exceeds cap of ${tmpCap}.` });
						return fNext();
					}
					let tmpResults = [];
					let tmpErrors = [];
					for (let i = 0; i < tmpEntries.length; i++)
					{
						let tmpEntry = tmpEntries[i] || {};
						let tmpHash = tmpEntry.WorkItemHash || '';
						if (!tmpHash)
						{
							tmpErrors.push({ Index: i, Error: 'WorkItemHash is required.' });
							continue;
						}
						let tmpUpdated = tmpCoordinator.updateProgress(tmpHash, tmpEntry);
						if (!tmpUpdated)
						{
							tmpErrors.push({ Index: i, Error: `Work item [${tmpHash}] not found or not running.` });
						}
						else
						{
							tmpResults.push({ WorkItemHash: tmpHash, Updated: true });
						}
					}
					pResponse.send({ Items: tmpResults, Errors: tmpErrors });
					return fNext();
				}.bind(this)
			);

		// --- Upload Binary Result ---
		this._OratorServer.post
			(
				'/Beacon/Work/:WorkItemHash/Upload',
				function (pRequest, pResponse, fNext)
				{
					let tmpSession = this._requireSession(pRequest, pResponse, fNext);
					if (!tmpSession) { return; }

					let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
					if (!tmpCoordinator)
					{
						pResponse.send(500, { Error: 'BeaconCoordinator service not available.' });
						return fNext();
					}

					let tmpFilename = pRequest.headers['x-output-filename'] || 'output.bin';
					let tmpBody = pRequest.body;

					if (!tmpBody || !Buffer.isBuffer(tmpBody))
					{
						pResponse.send(400, { Error: 'Binary body required (Content-Type: application/octet-stream).' });
						return fNext();
					}

					this.log.info(`[Coordinator] Upload: work=${pRequest.params.WorkItemHash} filename=${tmpFilename} size=${tmpBody.length}`);

					let tmpResult = tmpCoordinator.recordResultUpload(pRequest.params.WorkItemHash, tmpFilename, tmpBody);

					if (!tmpResult)
					{
						pResponse.send(404, { Error: `Could not store upload for work item [${pRequest.params.WorkItemHash}].` });
						return fNext();
					}

					pResponse.send({ Success: true, FilePath: tmpResult.FilePath });
					return fNext();
				}.bind(this)
			);

		// --- Report Progress ---
		this._OratorServer.post
			(
				'/Beacon/Work/:WorkItemHash/Progress',
				function (pRequest, pResponse, fNext)
				{
					let tmpSession = this._requireSession(pRequest, pResponse, fNext);
					if (!tmpSession) { return; }

					let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
					if (!tmpCoordinator)
					{
						pResponse.send(500, { Error: 'BeaconCoordinator service not available.' });
						return fNext();
					}

					let tmpBody = pRequest.body || {};
					let tmpUpdated = tmpCoordinator.updateProgress(pRequest.params.WorkItemHash, tmpBody);

					if (!tmpUpdated)
					{
						pResponse.send(404, { Error: `Work item [${pRequest.params.WorkItemHash}] not found or not running.` });
						return fNext();
					}

					// WI #466: the fastest cancel channel for an action that reports progress, and the same shape
					// plansheet's own runner already uses -- the answer to a heartbeat carries the stop.
					let tmpPendingCancel = tmpCoordinator.pendingCancelFor(pRequest.params.WorkItemHash);
					pResponse.send({
						Success: true,
						WorkItemHash: pRequest.params.WorkItemHash,
						CancelRequested: !!tmpPendingCancel,
						CancelReason: tmpPendingCancel ? tmpPendingCancel.Reason : ''
					});
					return fNext();
				}.bind(this)
			);

		// --- Run Lifecycle: Start a hub-owned run ---
		this._OratorServer.post
			(
				'/Beacon/Run/Start',
				function (pRequest, pResponse, fNext)
				{
					let tmpSession = this._requireSession(pRequest, pResponse, fNext);
					if (!tmpSession) { return; }

					let tmpRunManager = this._getService('UltravisorBeaconRunManager');
					if (!tmpRunManager)
					{
						pResponse.send(500, { Error: 'BeaconRunManager service not available.' });
						return fNext();
					}

					let tmpBody = pRequest.body || {};
					let tmpIdempotency = pRequest.headers['x-idempotency-key'] || tmpBody.IdempotencyKey || '';

					let tmpRun = tmpRunManager.startRun({
						IdempotencyKey: tmpIdempotency,
						SubmitterTag: tmpBody.SubmitterTag || '',
						Metadata: tmpBody.Metadata || {}
					});

					pResponse.send({
						Success: true,
						RunID: tmpRun.RunID,
						State: tmpRun.State,
						StartedAt: tmpRun.StartedAt,
						IdempotencyKey: tmpRun.IdempotencyKey || ''
					});
					return fNext();
				}.bind(this)
			);

		// --- Run Lifecycle: End a run explicitly ---
		this._OratorServer.post
			(
				'/Beacon/Run/:RunID/End',
				function (pRequest, pResponse, fNext)
				{
					let tmpSession = this._requireSession(pRequest, pResponse, fNext);
					if (!tmpSession) { return; }

					let tmpRunManager = this._getService('UltravisorBeaconRunManager');
					if (!tmpRunManager)
					{
						pResponse.send(500, { Error: 'BeaconRunManager service not available.' });
						return fNext();
					}

					let tmpBody = pRequest.body || {};
					let tmpState = tmpBody.State || 'Ended';
					let tmpOK = tmpRunManager.endRun(pRequest.params.RunID, tmpState);
					if (!tmpOK)
					{
						pResponse.send(404, { Error: `Run [${pRequest.params.RunID}] not found.` });
						return fNext();
					}
					pResponse.send({ Success: true, RunID: pRequest.params.RunID, State: tmpState });
					return fNext();
				}.bind(this)
			);

		// --- Async Enqueue: returns the WorkItemHash immediately ---
		this._OratorServer.post
			(
				'/Beacon/Work/Enqueue',
				function (pRequest, pResponse, fNext)
				{
					let tmpSession = this._requireSession(pRequest, pResponse, fNext);
					if (!tmpSession) { return; }

					let tmpAdmission = this._admissionGate(pRequest, pResponse, 'enqueue');
					if (!tmpAdmission.Admitted)
					{
						return fNext();
					}

					let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
					if (!tmpCoordinator)
					{
						pResponse.send(500, { Error: 'BeaconCoordinator service not available.' });
						return fNext();
					}

					let tmpBody = pRequest.body || {};
					if (!tmpBody.Capability)
					{
						pResponse.send(400, { Error: 'Capability is required.' });
						return fNext();
					}
					if (this._refuseReservedCapability(tmpBody, pResponse, fNext)) { return; }
					if (this._refuseUnnamedStrictAffinity(tmpBody, pResponse, fNext)) { return; }

					// If the client didn't supply a RunID, mint one on the fly so
					// every enqueue ends up attached to a durable run record.
					let tmpRunID = tmpBody.RunID || '';
					if (!tmpRunID)
					{
						let tmpRunManager = this._getService('UltravisorBeaconRunManager');
						if (tmpRunManager)
						{
							let tmpIdempotency = pRequest.headers['x-idempotency-key'] || '';
							let tmpRun = tmpRunManager.startRun({
								IdempotencyKey: tmpIdempotency,
								SubmitterTag: tmpBody.SubmitterTag || '',
								Metadata: tmpBody.Metadata || {}
							});
							tmpRunID = tmpRun.RunID;
						}
					}

					let tmpWorkItemInfo = {
						RunID: tmpRunID,
						RunHash: tmpBody.RunHash || '',
						NodeHash: tmpBody.NodeHash || '',
						OperationHash: tmpBody.OperationHash || '',
						Capability: tmpBody.Capability,
						Action: tmpBody.Action || 'Execute',
						Settings: tmpBody.Settings || {},
						AffinityKey: tmpBody.AffinityKey || '',
						RequireAffinityMatch: !!tmpBody.RequireAffinityMatch,
						TimeoutMs: parseInt(tmpBody.TimeoutMs, 10) || 0,
						Priority: (tmpBody.Priority != null) ? parseInt(tmpBody.Priority, 10) : null
					};

					let tmpWorkItem = tmpCoordinator.enqueueWorkItem(tmpWorkItemInfo);
					pResponse.send({
						Success: true,
						RunID: tmpRunID,
						WorkItemHash: tmpWorkItem.WorkItemHash,
						Status: tmpWorkItem.Status,
						EnqueuedAt: tmpWorkItem.EnqueuedAt,
						Priority: tmpWorkItem.Priority
					});
					return fNext();
				}.bind(this)
			);

		// --- Work Item Cancellation ---
		this._OratorServer.post
			(
				'/Beacon/Work/:WorkItemHash/Cancel',
				function (pRequest, pResponse, fNext)
				{
					let tmpSession = this._requireSession(pRequest, pResponse, fNext);
					if (!tmpSession) { return; }

					let tmpScheduler = this._getService('UltravisorBeaconScheduler');
					if (!tmpScheduler)
					{
						pResponse.send(500, { Error: 'BeaconScheduler service not available.' });
						return fNext();
					}
					let tmpBody = pRequest.body || {};
					let tmpResult = tmpScheduler.requestCancel(pRequest.params.WorkItemHash,
						tmpBody.Reason || 'cancel requested');
					if (tmpResult.Error === 'not found')
					{
						pResponse.send(404, { Error: `Work item [${pRequest.params.WorkItemHash}] not found.` });
						return fNext();
					}
					pResponse.send(Object.assign({ Success: !tmpResult.Error, WorkItemHash: pRequest.params.WorkItemHash }, tmpResult));
					return fNext();
				}.bind(this)
			);

		// --- Work Item Cancellation Confirmed By The Beacon ---
		// The other half of /Cancel.  /Cancel is the operator asking;
		// this is the beacon reporting that it actually stopped.  They
		// are separate routes because they are separate events and a
		// polling beacon (no WebSocket to answer on) still needs a way
		// to say the second one.
		// WI #466: the HTTP twin of the WorkCancelAck WebSocket frame -- "I heard you", as distinct from the
		// Canceled route below, which is "I stopped". A polling beacon needs both, and without this one the
		// hub never sees an acknowledgement and re-offers the cancel on every heartbeat forever.
		this._OratorServer.post
			(
				'/Beacon/Work/:WorkItemHash/CancelAck',
				function (pRequest, pResponse, fNext)
				{
					let tmpSession = this._requireSession(pRequest, pResponse, fNext);
					if (!tmpSession) { return; }

					let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
					if (!tmpCoordinator)
					{
						pResponse.send(500, { Error: 'BeaconCoordinator service not available.' });
						return fNext();
					}

					let tmpBody = pRequest.body || {};
					let tmpAcknowledged = tmpCoordinator.acknowledgeCancel(pRequest.params.WorkItemHash, tmpBody.BeaconID);
					pResponse.send({
						Success: true,
						WorkItemHash: pRequest.params.WorkItemHash,
						Acknowledged: !!tmpAcknowledged
					});
					return fNext();
				}.bind(this)
			);

		this._OratorServer.post
			(
				'/Beacon/Work/:WorkItemHash/Canceled',
				function (pRequest, pResponse, fNext)
				{
					let tmpSession = this._requireSession(pRequest, pResponse, fNext);
					if (!tmpSession) { return; }

					let tmpScheduler = this._getService('UltravisorBeaconScheduler');
					if (!tmpScheduler)
					{
						pResponse.send(500, { Error: 'BeaconScheduler service not available.' });
						return fNext();
					}

					let tmpBody = pRequest.body || {};
					let tmpResult = tmpScheduler.confirmCancel(pRequest.params.WorkItemHash,
						tmpBody.Reason || '');

					if (tmpResult.Error === 'not found')
					{
						pResponse.send(404, { Error: `Work item [${pRequest.params.WorkItemHash}] not found.` });
						return fNext();
					}

					pResponse.send(Object.assign({ Success: !tmpResult.Error, WorkItemHash: pRequest.params.WorkItemHash }, tmpResult));
					return fNext();
				}.bind(this)
			);

		// --- Work Item Reorder (Upcoming bucket) ---
		this._OratorServer.post
			(
				'/Beacon/Work/:WorkItemHash/Reorder',
				function (pRequest, pResponse, fNext)
				{
					let tmpSession = this._requireSession(pRequest, pResponse, fNext);
					if (!tmpSession) { return; }

					let tmpScheduler = this._getService('UltravisorBeaconScheduler');
					if (!tmpScheduler)
					{
						pResponse.send(500, { Error: 'BeaconScheduler service not available.' });
						return fNext();
					}
					let tmpBody = pRequest.body || {};
					let tmpDirection = tmpBody.Direction;
					if (tmpDirection !== 'up' && tmpDirection !== 'down')
					{
						pResponse.send(400, { Error: 'Direction must be "up" or "down".' });
						return fNext();
					}
					let tmpResult = tmpScheduler.reorderWorkItem(pRequest.params.WorkItemHash, tmpDirection);
					if (tmpResult.Error === 'not found')
					{
						pResponse.send(404, { Error: `Work item [${pRequest.params.WorkItemHash}] not found.` });
						return fNext();
					}
					if (!tmpResult.Reordered)
					{
						// 409 for "can't reorder in this state" (at edge, not Upcoming, etc.)
						pResponse.send(409, tmpResult);
						return fNext();
					}
					pResponse.send(Object.assign({ Success: true }, tmpResult));
					return fNext();
				}.bind(this)
			);

		// --- Per-Work-Item Event Log ---
		// Read-only — matches the no-auth precedent of /Beacon/Queue
		// and /Manifest/:hash. Retold-Labs proxies this for the /queue
		// drawer so the lab user can see what happened to a work item
		// without needing a separate ultravisor session. (Cancel and
		// Reorder, the state-changing siblings, still require a session.)
		this._OratorServer.get
			(
				'/Beacon/Work/:WorkItemHash/Events',
				function (pRequest, pResponse, fNext)
				{
					// Read via the persistence bridge — beacon-backed when
					// connected, local QueueStore otherwise. The bridge
					// returns {Available, Success, WorkItem|Events, Reason}
					// so we can distinguish "no backend at all" (503),
					// "unknown work item" (404), and success (200).
					let tmpBridge = this._getService('UltravisorQueuePersistenceBridge');
					if (!tmpBridge)
					{
						pResponse.send(503, { Error: 'QueuePersistenceBridge service not available.' });
						return fNext();
					}

					let tmpHash = pRequest.params.WorkItemHash;
					let tmpLimit = pRequest.query ? parseInt(pRequest.query.limit, 10) || 500 : 500;

					tmpBridge.getWorkItemByHash(tmpHash).then((pItemResult) =>
					{
						if (!pItemResult || !pItemResult.Available)
						{
							pResponse.send(503, { Error: 'No persistence backend available.' });
							return fNext();
						}
						if (!pItemResult.Success || !pItemResult.WorkItem)
						{
							pResponse.send(404, { Error: `Work item [${tmpHash}] not found.` });
							return fNext();
						}
						return tmpBridge.getEvents(tmpHash, tmpLimit).then((pEventsResult) =>
						{
							pResponse.send({
								WorkItemHash: tmpHash,
								Events: (pEventsResult && pEventsResult.Events) || []
							});
							return fNext();
						});
					}).catch((pErr) =>
					{
						pResponse.send(500, { Error: 'Bridge dispatch failed: ' + (pErr && pErr.message) });
						return fNext();
					});
				}.bind(this)
			);

		// --- Queue Snapshot (buckets + summary + items) ---
		this._OratorServer.get
			(
				'/Beacon/Queue',
				function (pRequest, pResponse, fNext)
				{
					let tmpScheduler = this._getService('UltravisorBeaconScheduler');
					let tmpSummary = tmpScheduler ? tmpScheduler.summarize() : null;
					// Restify's queryParser plugin isn't installed on this
					// server, so pRequest.query is undefined. Parse the URL
					// directly. Cheap, no dependency.
					let tmpQuery = _parseQueryString(pRequest.url || '');
					let tmpBucket = tmpQuery.bucket || null;
					let tmpLimit = parseInt(tmpQuery.limit, 10) || 200;

					let tmpItems = this._redactAuthWorkItems(tmpScheduler ? tmpScheduler.listBuckets(tmpBucket, tmpLimit) : []);

					// History is opt-in via ?include=history. When opted in,
					// pull through the persistence bridge so a connected
					// QueuePersistence beacon owns the long-tail history view.
					let tmpWantsHistory = tmpQuery.include === 'history';
					if (!tmpWantsHistory)
					{
						pResponse.send({ Summary: tmpSummary, Items: tmpItems, History: null });
						return fNext();
					}
					let tmpBridge = this._getService('UltravisorQueuePersistenceBridge');
					if (!tmpBridge)
					{
						pResponse.send({ Summary: tmpSummary, Items: tmpItems, History: null });
						return fNext();
					}
					tmpBridge.listWorkItems({ Limit: tmpLimit, OrderBy: '-EnqueuedAt' })
						.then((pHistResult) =>
						{
							let tmpHistorical = (pHistResult && pHistResult.WorkItems)
								? this._redactAuthWorkItems(pHistResult.WorkItems)
								: null;
							pResponse.send({
								Summary: tmpSummary,
								Items: tmpItems,
								History: tmpHistorical
							});
							return fNext();
						})
						.catch(() =>
						{
							// Don't fail the whole snapshot if history
							// fetch errors — return what we have.
							pResponse.send({ Summary: tmpSummary, Items: tmpItems, History: null });
							return fNext();
						});
				}.bind(this)
			);

		// --- Observer (Phase 3) ---
		// Snapshot endpoint returns the AI-ready system view in one JSON
		// document: working beacons + liveness, in-process operations,
		// upcoming queue items + their BlockingReason, and the recent
		// terminal ring. Intended both for the UI and for an LLM
		// coordinator that wants the whole picture in one fetch.
		this._OratorServer.get
			(
				'/Observer/Snapshot',
				function (pRequest, pResponse, fNext)
				{
					let tmpObs = this._getService('UltravisorObserver');
					if (!tmpObs)
					{
						pResponse.send(503, { Error: 'Observer service not available.' });
						return fNext();
					}
					try
					{
						let tmpSnapshot = tmpObs.buildSnapshot();
						pResponse.send(tmpSnapshot);
					}
					catch (pErr)
					{
						pResponse.send(500, { Error: pErr.message });
					}
					return fNext();
				}.bind(this)
			);

		this._OratorServer.get
			(
				'/Observer/History',
				function (pRequest, pResponse, fNext)
				{
					let tmpObs = this._getService('UltravisorObserver');
					if (!tmpObs)
					{
						pResponse.send(503, { Error: 'Observer service not available.' });
						return fNext();
					}
					let tmpQuery = _parseQueryString(pRequest.url || '');
					let tmpSince = tmpQuery.since || null;
					try
					{
						pResponse.send({ Events: tmpObs.getHistorySince(tmpSince) });
					}
					catch (pErr)
					{
						pResponse.send(500, { Error: pErr.message });
					}
					return fNext();
				}.bind(this)
			);

		// --- Long-poll event streams (Phase 4 — Pillar 3) ---
		// Same envelope shape WS subscribers see; same EventGUID cursor
		// protocol. waitMs=0 → short-poll (return immediately with
		// whatever's after `since`). waitMs>0 → long-poll (server holds
		// the request until either an envelope arrives or waitMs
		// elapses). 410 Gone when the cursor is older than the ring.
		this._OratorServer.get
			(
				'/Queue/Events',
				function (pRequest, pResponse, fNext)
				{
					return this._handleLongPollRequest(pRequest, pResponse, fNext, 'queue', null);
				}.bind(this)
			);

		this._OratorServer.get
			(
				'/Observer/Events',
				function (pRequest, pResponse, fNext)
				{
					return this._handleLongPollRequest(pRequest, pResponse, fNext, 'observer', 'observer.');
				}.bind(this)
			);

		// --- Unified timeline (Phase 5) ---
		// Returns a normalized event stream covering past (from the
		// historical store), present (in-flight from the work queue),
		// and future (predicted dispatch from the projector). Live
		// tailing via waitMs uses the broadcast tap; replay mode is
		// the same response with waitMs=0 and a fixed time range.
		this._OratorServer.get
			(
				'/Timeline',
				function (pRequest, pResponse, fNext)
				{
					return this._handleTimelineRequest(pRequest, pResponse, fNext);
				}.bind(this)
			);

		// --- Timeline anomalies (Phase 7) ---
		// Per-bucket anomaly score for the current window. v1 uses a
		// static-threshold scorer over the same `/Timeline?bucket=auto`
		// data — Failed or Stalled count > 5/bucket triggers a spike.
		// This is the cheap version called out in
		// /Users/steven/.claude/plans/uv-timeline-views-future.md; the
		// rolling-baseline / window-function version is a follow-up.
		this._OratorServer.get
			(
				'/Timeline/Anomalies',
				function (pRequest, pResponse, fNext)
				{
					return this._handleTimelineAnomaliesRequest(pRequest, pResponse, fNext);
				}.bind(this)
			);

		// --- One-time admin bootstrap (no session required) ---
		// Body: {Token, UserSpec:{Username, Password, Roles?}}
		// Dispatches AUTH_BootstrapAdmin via the bridge. Intentionally
		// unauthenticated — the bootstrap is the chicken-and-egg path
		// for creating the very first admin in a fresh non-promiscuous
		// mesh, before any session exists. Defense in depth: the auth
		// beacon validates the token via constant-time compare AND
		// consumes it on first success, so brute-force or replay
		// attempts past the first hit fail.
		this._OratorServer.post
			(
				'/Beacon/BootstrapAdmin',
				function (pRequest, pResponse, fNext)
				{
					let tmpBridge = this._getService('UltravisorAuthBeaconBridge');
					if (!tmpBridge)
					{
						pResponse.send(503, { Success: false, Reason: 'AuthBeaconBridge not available' });
						return fNext();
					}
					if (!tmpBridge.isAvailable())
					{
						pResponse.send(503, { Success: false, Reason: 'No auth beacon connected' });
						return fNext();
					}
					let tmpBody = pRequest.body || {};
					tmpBridge.bootstrapAdmin(tmpBody.Token, tmpBody.UserSpec || {})
						.then((pResult) =>
						{
							let tmpStatus = (pResult && pResult.Success) ? 200 : 400;
							if (pResult && /not (supported|reachable)/i.test(pResult.Reason || ''))
							{
								tmpStatus = 503;
							}
							pResponse.send(tmpStatus, pResult || { Success: false });
							return fNext();
						})
						.catch((pErr) =>
						{
							pResponse.send(502,
							{
								Success: false,
								Error: 'Bootstrap dispatch failed',
								Reason: (pErr && pErr.message) || String(pErr)
							});
							return fNext();
						});
				}.bind(this)
			);

		// --- Direct Dispatch (synchronous) ---
		this._OratorServer.post
			(
				'/Beacon/Work/Dispatch',
				function (pRequest, pResponse, fNext)
				{
					let tmpSession = this._requireSession(pRequest, pResponse, fNext);
					if (!tmpSession) { return; }

					let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
					if (!tmpCoordinator)
					{
						pResponse.send(500, { Success: false, Error: 'BeaconCoordinator service not available.' });
						return fNext();
					}

					let tmpBody = pRequest.body || {};
					if (!tmpBody.Capability)
					{
						pResponse.send(400, { Success: false, Error: 'Capability is required.' });
						return fNext();
					}
					if (this._refuseReservedCapability(tmpBody, pResponse, fNext)) { return; }
					if (this._refuseUnnamedStrictAffinity(tmpBody, pResponse, fNext)) { return; }

					// Check if any Beacons are registered
					let tmpBeacons = tmpCoordinator.listBeacons();
					if (tmpBeacons.length === 0)
					{
						pResponse.send(503, { Success: false, Error: 'No Beacon workers are registered.' });
						return fNext();
					}

					// Disable request timeout for long-running dispatch
					if (pRequest.connection)
					{
						pRequest.connection.setTimeout(0);
					}

					let tmpWorkItemInfo = {
						Capability: tmpBody.Capability || 'Shell',
						Action: tmpBody.Action || 'Execute',
						Settings: tmpBody.Settings || {},
						AffinityKey: tmpBody.AffinityKey || '',
						RequireAffinityMatch: !!tmpBody.RequireAffinityMatch,
						TimeoutMs: tmpBody.TimeoutMs || 300000
					};

					tmpCoordinator.dispatchAndWait(tmpWorkItemInfo,
						(pError, pResult) =>
						{
							if (pError)
							{
								pResponse.send(500, { Success: false, Error: pError.message });
								return fNext();
							}

							pResponse.send(pResult);
							return fNext();
						});
				}.bind(this)
			);

		// --- Streaming Dispatch (binary-framed) ---
		this._OratorServer.post
			(
				'/Beacon/Work/DispatchStream',
				function (pRequest, pResponse, fNext)
				{
					let tmpSession = this._requireSession(pRequest, pResponse, fNext);
					if (!tmpSession) { return; }

					let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
					if (!tmpCoordinator)
					{
						pResponse.send(500, { Success: false, Error: 'BeaconCoordinator service not available.' });
						return fNext();
					}

					let tmpBody = pRequest.body || {};
					if (!tmpBody.Capability)
					{
						pResponse.send(400, { Success: false, Error: 'Capability is required.' });
						return fNext();
					}
					if (this._refuseReservedCapability(tmpBody, pResponse, fNext)) { return; }
					if (this._refuseUnnamedStrictAffinity(tmpBody, pResponse, fNext)) { return; }

					// Check if any Beacons are registered
					let tmpBeacons = tmpCoordinator.listBeacons();
					if (tmpBeacons.length === 0)
					{
						pResponse.send(503, { Success: false, Error: 'No Beacon workers are registered.' });
						return fNext();
					}

					// Disable request timeout for long-running dispatch
					if (pRequest.connection)
					{
						pRequest.connection.setTimeout(0);
					}

					// Set up binary streaming response — bypass Restify formatters
					pResponse.writeHead(200, {
						'Content-Type': 'application/octet-stream',
						'Transfer-Encoding': 'chunked',
						'X-Ultravisor-Protocol': 'binary-frames-v1'
					});

					// Frame type codes:
					//   0x01 = Progress  (JSON payload)
					//   0x02 = Intermediate binary data (raw bytes)
					//   0x03 = Final binary output (raw bytes)
					//   0x04 = Result metadata (JSON payload)
					//   0x05 = Error (JSON payload)
					// Frame format: [1 byte type][4 bytes payload length (uint32 big-endian)][payload]

					let tmpStreamEnded = false;

					let tmpWriteFrame = function (pType, pData)
					{
						if (tmpStreamEnded) { return; }

						if (pType === 'end')
						{
							tmpStreamEnded = true;
							pResponse.end();
							return;
						}

						let tmpTypeCode;
						let tmpPayload;

						switch (pType)
						{
							case 'progress':
								tmpTypeCode = 0x01;
								tmpPayload = Buffer.from(JSON.stringify(pData));
								break;
							case 'data':
								tmpTypeCode = 0x02;
								tmpPayload = Buffer.isBuffer(pData) ? pData : Buffer.from(pData);
								break;
							case 'binary':
								tmpTypeCode = 0x03;
								tmpPayload = Buffer.isBuffer(pData) ? pData : Buffer.from(pData);
								break;
							case 'result':
								tmpTypeCode = 0x04;
								tmpPayload = Buffer.from(JSON.stringify(pData));
								break;
							case 'error':
								tmpTypeCode = 0x05;
								tmpPayload = Buffer.from(JSON.stringify(pData));
								break;
							default:
								return;
						}

						// Write frame: [type (1 byte)][length (4 bytes big-endian)][payload]
						let tmpHeader = Buffer.alloc(5);
						tmpHeader.writeUInt8(tmpTypeCode, 0);
						tmpHeader.writeUInt32BE(tmpPayload.length, 1);

						pResponse.write(tmpHeader);
						pResponse.write(tmpPayload);
					};

					let tmpWorkItemInfo = {
						Capability: tmpBody.Capability || 'Shell',
						Action: tmpBody.Action || 'Execute',
						Settings: tmpBody.Settings || {},
						AffinityKey: tmpBody.AffinityKey || '',
						RequireAffinityMatch: !!tmpBody.RequireAffinityMatch,
						TimeoutMs: tmpBody.TimeoutMs || 300000
					};

					tmpCoordinator.dispatchAndStream(tmpWorkItemInfo, tmpWriteFrame);
				}.bind(this)
			);

		// --- Beacon Capabilities (no auth – management UI) ---
		this._OratorServer.get
			(
				'/Beacon/Capabilities',
				function (pRequest, pResponse, fNext)
				{
					let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
					if (!tmpCoordinator)
					{
						pResponse.send({ Capabilities: [] });
						return fNext();
					}

					let tmpBeacons = tmpCoordinator.listBeacons();
					let tmpCapabilitySet = {};

					for (let i = 0; i < tmpBeacons.length; i++)
					{
						let tmpCaps = tmpBeacons[i].Capabilities || [];
						for (let j = 0; j < tmpCaps.length; j++)
						{
							tmpCapabilitySet[tmpCaps[j]] = true;
						}
					}

					pResponse.send({
						Capabilities: Object.keys(tmpCapabilitySet),
						BeaconCount: tmpBeacons.length,
						ActionCatalog: tmpCoordinator.getActionCatalog()
					});
					return fNext();
				}.bind(this)
			);

		// --- Action Catalog Introspection (no auth – management UI) ---
		this._OratorServer.get
			(
				'/Beacon/Actions',
				function (pRequest, pResponse, fNext)
				{
					let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
					if (!tmpCoordinator)
					{
						pResponse.send({ Actions: [] });
						return fNext();
					}

					let tmpCapability = pRequest.query && pRequest.query.Capability;
					let tmpActions = tmpCapability
						? tmpCoordinator.getActionCatalogForCapability(tmpCapability)
						: tmpCoordinator.getActionCatalog();

					pResponse.send({ Actions: tmpActions });
					return fNext();
				}.bind(this)
			);

		// --- Fail Work Item ---
		this._OratorServer.post
			(
				'/Beacon/Work/:WorkItemHash/Error',
				function (pRequest, pResponse, fNext)
				{
					let tmpSession = this._requireSession(pRequest, pResponse, fNext);
					if (!tmpSession) { return; }

					let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
					if (!tmpCoordinator)
					{
						pResponse.send(500, { Error: 'BeaconCoordinator service not available.' });
						return fNext();
					}

					let tmpBody = pRequest.body || {};
					tmpCoordinator.failWorkItem(pRequest.params.WorkItemHash,
						{ ErrorMessage: tmpBody.ErrorMessage || 'Unknown error', Log: tmpBody.Log || [] },
						function (pError)
						{
							if (pError)
							{
								pResponse.send(400, { Error: pError.message });
								return fNext();
							}

							pResponse.send({ Status: 'Failed', WorkItemHash: pRequest.params.WorkItemHash });
							return fNext();
						});
				}.bind(this)
			);

		// ────────────────────────────────────────────────────────────
		// Fleet management — per-(beacon, model) install/enable state
		// ────────────────────────────────────────────────────────────

		// GET /Fleet — full snapshot for the operator UI: beacons,
		// available models from registered catalogs, current
		// installations, runtime states, registered runtimes/catalogs.
		this._OratorServer.get
			(
				'/Fleet',
				function (pRequest, pResponse, fNext)
				{
					let tmpFleet = this._getService('UltravisorFleetManager');
					if (!tmpFleet)
					{
						pResponse.send(500, { Error: 'FleetManager service not available.' });
						return fNext();
					}
					try
					{
						pResponse.send(tmpFleet.getFleetSnapshot());
					}
					catch (pErr)
					{
						this.log.warn(`GET /Fleet failed: ${pErr.message}`);
						pResponse.send(500, { Error: pErr.message });
					}
					return fNext();
				}.bind(this)
			);

		// GET /Fleet/AvailableModels — just the model catalog, no beacons.
		this._OratorServer.get
			(
				'/Fleet/AvailableModels',
				function (pRequest, pResponse, fNext)
				{
					let tmpFleet = this._getService('UltravisorFleetManager');
					if (!tmpFleet)
					{
						pResponse.send(500, { Error: 'FleetManager service not available.' });
						return fNext();
					}
					try
					{
						let tmpMap = tmpFleet.scanAvailableModels();
						let tmpList = [];
						for (let tmpM of tmpMap.values())
						{
							tmpList.push({
								ModelKey: tmpM.ModelKey,
								ModelName: tmpM.ModelName,
								DisplayName: tmpM.DisplayName,
								CatalogName: tmpM.CatalogName,
								ModelSourceDir: tmpM.ModelSourceDir
							});
						}
						pResponse.send({ Models: tmpList });
					}
					catch (pErr)
					{
						pResponse.send(500, { Error: pErr.message });
					}
					return fNext();
				}.bind(this)
			);

		// GET /Fleet/Beacons/:BeaconID/Installations — per-beacon view.
		this._OratorServer.get
			(
				'/Fleet/Beacons/:BeaconID/Installations',
				function (pRequest, pResponse, fNext)
				{
					let tmpFleetStore = this._getService('UltravisorBeaconFleetStore');
					if (!tmpFleetStore)
					{
						pResponse.send(500, { Error: 'FleetStore service not available.' });
						return fNext();
					}
					try
					{
						let tmpBeaconID = pRequest.params.BeaconID;
						pResponse.send({
							BeaconID: tmpBeaconID,
							ModelInstallations: tmpFleetStore.listModelInstallations({ BeaconID: tmpBeaconID }),
							RuntimeInstallations: tmpFleetStore.listRuntimeInstallations({ BeaconID: tmpBeaconID })
						});
					}
					catch (pErr)
					{
						pResponse.send(500, { Error: pErr.message });
					}
					return fNext();
				}.bind(this)
			);

		// POST /Fleet/Install — body: { BeaconID, ModelKey, EnableAfterInstall? }
		this._OratorServer.post
			(
				'/Fleet/Install',
				function (pRequest, pResponse, fNext)
				{
					let tmpFleet = this._getService('UltravisorFleetManager');
					if (!tmpFleet)
					{
						pResponse.send(500, { Error: 'FleetManager service not available.' });
						return fNext();
					}
					let tmpBody = pRequest.body || {};
					if (!tmpBody.BeaconID || !tmpBody.ModelKey)
					{
						pResponse.send(400, { Error: 'BeaconID and ModelKey required.' });
						return fNext();
					}
					// Async fire-and-forget — operator polls the snapshot
					// for progress. Return immediately so the UI doesn't
					// block on a multi-GB push.
					tmpFleet.installModel(
						tmpBody.BeaconID, tmpBody.ModelKey,
						{ EnableAfterInstall: !!tmpBody.EnableAfterInstall })
						.catch((pErr) =>
						{
							this.log.warn(
								`POST /Fleet/Install threw async: ${pErr.message}`);
						});
					pResponse.send({
						Success: true,
						BeaconID: tmpBody.BeaconID,
						ModelKey: tmpBody.ModelKey,
						Status: 'queued',
						Message: 'Install initiated. Poll GET /Fleet for progress.'
					});
					return fNext();
				}.bind(this)
			);

		// POST /Fleet/Uninstall — body: { BeaconID, ModelKey }
		this._OratorServer.post
			(
				'/Fleet/Uninstall',
				function (pRequest, pResponse, fNext)
				{
					let tmpFleet = this._getService('UltravisorFleetManager');
					if (!tmpFleet)
					{
						pResponse.send(500, { Error: 'FleetManager service not available.' });
						return fNext();
					}
					let tmpBody = pRequest.body || {};
					if (!tmpBody.BeaconID || !tmpBody.ModelKey)
					{
						pResponse.send(400, { Error: 'BeaconID and ModelKey required.' });
						return fNext();
					}
					tmpFleet.uninstallModel(tmpBody.BeaconID, tmpBody.ModelKey)
						.then((pResult) =>
						{
							pResponse.send(Object.assign({
								Success: !pResult || pResult.Status === 'Success',
								BeaconID: tmpBody.BeaconID,
								ModelKey: tmpBody.ModelKey
							}, pResult || {}));
							return fNext();
						})
						.catch((pErr) =>
						{
							pResponse.send(500, { Error: pErr.message });
							return fNext();
						});
				}.bind(this)
			);

		// POST /Fleet/Enable — body: { BeaconID, ModelKey }
		this._OratorServer.post
			(
				'/Fleet/Enable',
				function (pRequest, pResponse, fNext)
				{
					let tmpFleet = this._getService('UltravisorFleetManager');
					if (!tmpFleet)
					{
						pResponse.send(500, { Error: 'FleetManager service not available.' });
						return fNext();
					}
					let tmpBody = pRequest.body || {};
					if (!tmpBody.BeaconID || !tmpBody.ModelKey)
					{
						pResponse.send(400, { Error: 'BeaconID and ModelKey required.' });
						return fNext();
					}
					try
					{
						let tmpRow = tmpFleet.enableModel(tmpBody.BeaconID, tmpBody.ModelKey);
						pResponse.send({ Success: true, Installation: tmpRow });
					}
					catch (pErr)
					{
						pResponse.send(500, { Error: pErr.message });
					}
					return fNext();
				}.bind(this)
			);

		// POST /Fleet/Disable — body: { BeaconID, ModelKey }
		this._OratorServer.post
			(
				'/Fleet/Disable',
				function (pRequest, pResponse, fNext)
				{
					let tmpFleet = this._getService('UltravisorFleetManager');
					if (!tmpFleet)
					{
						pResponse.send(500, { Error: 'FleetManager service not available.' });
						return fNext();
					}
					let tmpBody = pRequest.body || {};
					if (!tmpBody.BeaconID || !tmpBody.ModelKey)
					{
						pResponse.send(400, { Error: 'BeaconID and ModelKey required.' });
						return fNext();
					}
					try
					{
						let tmpRow = tmpFleet.disableModel(tmpBody.BeaconID, tmpBody.ModelKey);
						pResponse.send({ Success: true, Installation: tmpRow });
					}
					catch (pErr)
					{
						pResponse.send(500, { Error: pErr.message });
					}
					return fNext();
				}.bind(this)
			);

		// --- Persistence assignment (Session 3) ---
		// The lab POSTs an explicit persistence assignment to a running
		// UV; both bridges' setPersistenceAssignment fires their bootstrap
		// state machines if the chosen beacon is already Online. The GET
		// returns the merged Queue + Manifest status object the lab status
		// pill polls. See docs/features/persistence-via-databeacon.md.
		this._OratorServer.post
			(
				'/Ultravisor/Persistence/Assign',
				function (pRequest, pResponse, fNext)
				{
					let tmpSession = this._requireSession(pRequest, pResponse, fNext);
					if (tmpSession === null) return;

					let tmpQueueBridge = this._getService('UltravisorQueuePersistenceBridge');
					let tmpManifestBridge = this._getService('UltravisorManifestStoreBridge');
					if (!tmpQueueBridge || !tmpManifestBridge)
					{
						pResponse.send(502, { Error: 'Persistence bridges not available.' });
						return fNext();
					}

					let tmpBody = pRequest.body || {};
					let tmpBeaconID = (tmpBody.BeaconID === null || tmpBody.BeaconID === undefined) ? null : String(tmpBody.BeaconID);
					let tmpIDConn = parseInt(tmpBody.IDBeaconConnection, 10) || 0;

					try
					{
						if (!tmpBeaconID)
						{
							tmpQueueBridge.clearPersistenceAssignment();
							tmpManifestBridge.clearPersistenceAssignment();
						}
						else
						{
							tmpQueueBridge.setPersistenceAssignment(tmpBeaconID, tmpIDConn);
							tmpManifestBridge.setPersistenceAssignment(tmpBeaconID, tmpIDConn);
						}
					}
					catch (pErr)
					{
						pResponse.send(500, { Error: pErr.message || String(pErr) });
						return fNext();
					}

					pResponse.send(
					{
						Success: true,
						Queue: tmpQueueBridge.getPersistenceStatus(),
						Manifest: tmpManifestBridge.getPersistenceStatus()
					});
					return fNext();
				}.bind(this)
			);

		this._OratorServer.get
			(
				'/Ultravisor/Persistence/Status',
				function (pRequest, pResponse, fNext)
				{
					let tmpSession = this._requireSession(pRequest, pResponse, fNext);
					if (tmpSession === null) return;

					let tmpQueueBridge = this._getService('UltravisorQueuePersistenceBridge');
					let tmpManifestBridge = this._getService('UltravisorManifestStoreBridge');
					if (!tmpQueueBridge || !tmpManifestBridge)
					{
						pResponse.send(502, { Error: 'Persistence bridges not available.' });
						return fNext();
					}

					pResponse.send(
					{
						Queue: tmpQueueBridge.getPersistenceStatus(),
						Manifest: tmpManifestBridge.getPersistenceStatus()
					});
					return fNext();
				}.bind(this)
			);

		return fCallback();
	}

	start(fCallback)
	{
		const tmpAnticipate = this.fable.newAnticipate();

		tmpAnticipate.anticipate(
			function (fNext)
			{
				// Initialize the Orator service
				if (!this.fable.settings.APIServerPort)
				{
					if (this.fable?.ProgramConfiguration?.UltravisorAPIServerPort)
					{
						this.fable.settings.APIServerPort = this.fable.ProgramConfiguration.UltravisorAPIServerPort;
					}
					else
					{
						this.fable.settings.APIServerPort = 55555;
					}
				}
				return fNext();
			}.bind(this));

		this._Orator = this.fable.instantiateServiceProvider('Orator', {});

		tmpAnticipate.anticipate(
			function (fNext)
			{
				this.log.info(`Initializing Ultravisor Orator API Server on port ${this.fable.settings.APIServerPort}`);
				this._Orator.initialize(
					function (pError)
					{
						if (pError)
						{
							this.log.info(`Error initializing Orator for Ultravisor ${pError}`, pError);
							return fCallback(pError);
						}
						this.log.info(`Orator initialized for Ultravisor API Server on port ${this.fable.settings.APIServerPort}`);
						return fNext();
					}.bind(this));
			}.bind(this));

		tmpAnticipate.anticipate(
			function (fNext)
			{
				// Enable JSON body parsing for POST/PUT requests
				this._OratorServer.server.use(this._OratorServer.bodyParser());
				return fNext();
			}.bind(this));

		// Phase 4 — Pillar 4: force `Connection: keep-alive` on every
		// response so any HTTP/1.1 client respecting RFC 9112 §9.3 gets
		// pooled "by accident" — eliminates the EADDRNOTAVAIL failure
		// mode for clients that don't configure their own keep-alive
		// agent. Idempotent if the underlying server already sets it.
		tmpAnticipate.anticipate(
			function (fNext)
			{
				try
				{
					this._OratorServer.server.use(function (pReq, pRes, fGo)
					{
						pRes.setHeader('Connection', 'keep-alive');
						return fGo();
					});
				}
				catch (pErr) { /* best effort */ }
				return fNext();
			}.bind(this));

		// Global authentication gate — see _enforceAuthentication(). Registered
		// as a `use` handler so it covers every routed request (restify's
		// use-chain is consulted at request time, independent of route
		// registration order). The handler reads `_OratorAuth` lazily at
		// request time, so installing it here — before that provider is
		// instantiated in the next step — is safe: nothing is served until
		// listen().
		tmpAnticipate.anticipate(
			function (fNext)
			{
				try
				{
					this._OratorServer.server.use(this._enforceAuthentication.bind(this));
					this.log.info('Ultravisor: authentication gate installed (enforced when an auth-beacon is connected; promiscuous otherwise).');
				}
				catch (pErr)
				{
					this.log.error('Ultravisor: failed to install authentication gate: ' + (pErr && pErr.message));
				}
				return fNext();
			}.bind(this));

		tmpAnticipate.anticipate(
			function (fNext)
			{
				this.fable.addServiceTypeIfNotExists('OratorAuthentication', libOratorAuthentication);

				// Wire orator-authentication's BeaconAuthenticator hook
				// at construction time — orator-auth installs the provider
				// in its constructor when this option is present, so we
				// don't need any setAuthenticator() call here. The
				// dispatcher is a thin wrapper around the bridge so that
				// orator-authentication itself stays free of any
				// ultravisor-specific imports.
				let tmpBeaconAuth =
				{
					Dispatcher: (pCapability, pAction, pSettings) =>
					{
						let tmpBridge = this._getService('UltravisorAuthBeaconBridge');
						if (!tmpBridge)
						{
							return Promise.resolve({ Outputs: { Success: false, Reason: 'No bridge' } });
						}
						// dispatchAction returns {Available, ...Outputs} —
						// wrap it in {Outputs:...} so the orator-auth
						// provider's response-shape parser unwraps cleanly
						// (it accepts either bare outputs or an Outputs
						// envelope, but the envelope is more honest about
						// where the data came from).
						return tmpBridge.dispatchAction(pAction, pSettings)
							.then((pResult) => ({ Outputs: pResult }));
					}
				};

				this._OratorAuth = this.fable.instantiateServiceProvider('OratorAuthentication',
					{
						RoutePrefix: '/1.0/',
						SessionTTL: this.fable.settings.UltravisorBeaconSessionTTLMs || 86400000,
						CookieHttpOnly: true,
						CookieSecure: false,
						BeaconAuthenticator: tmpBeaconAuth
					});
				this._OratorAuth.connectRoutes();
				this.log.info('Ultravisor: OratorAuthentication routes registered.');

				// User management routes — REST surface for the auth-beacon
				// AUTH_*User actions, gated by orator-auth sessions + a
				// configurable IsAdmin check. Mounted under the same /1.0/
				// prefix so login cookies cover both paths. The helper
				// itself lives in the auth-beacon module so any other
				// orator-auth consumer can use it (lab, content-system, ...).
				try
				{
					let libUserMgmtRoutes = require('ultravisor-auth-beacon/source/server-routes.cjs');
					libUserMgmtRoutes.mountUserManagementRoutes(this._OratorServer.server,
					{
						OratorAuth: this._OratorAuth,
						RoutePrefix: '/1.0/',
						Log: this.log,
						Dispatcher: (pAction, pSettings) =>
						{
							let tmpBridge = this._getService('UltravisorAuthBeaconBridge');
							if (!tmpBridge)
							{
								return Promise.resolve({ Success: false, Reason: 'No bridge' });
							}
							return tmpBridge.dispatchAction(pAction, pSettings);
						}
					});
				}
				catch (pUMError)
				{
					// Non-fatal: ultravisor still works without user-mgmt
					// routes. The auth flow still functions through
					// orator-auth + the bridge. Log loud so an operator
					// noticing missing /Users endpoints can find the cause.
					this.log.warn('Ultravisor: user-management route mount failed: '
						+ (pUMError && pUMError.message)
						+ ' — Login still works, user CRUD endpoints disabled.');
				}
				return fNext();
			}.bind(this));

		tmpAnticipate.anticipate(
			function (fNext)
			{
				this.wireEndpoints(
					function (pError)
					{
						if (pError)
						{
							this.log.info(`Error wiring Ultravisor API Server endpoints: ${pError}`, pError);
							return fCallback(pError);
						}
						this.log.info(`Ultravisor API Server endpoints wired successfully.`);
						return fNext();
					}.bind(this));
			}.bind(this));

		tmpAnticipate.anticipate(
			function (fNext)
			{
				let tmpWebInterfacePath = this.fable?.ProgramConfiguration?.UltravisorWebInterfacePath;
				if (tmpWebInterfacePath && (typeof tmpWebInterfacePath === 'string'))
				{
					// Resolve relative paths against the current working directory
					let tmpResolvedPath = libPath.resolve(process.cwd(), tmpWebInterfacePath);
					this.log.info(`Ultravisor: Serving web interface from [${tmpResolvedPath}]`);

					// Workaround: Orator's addStaticRoute serves bare "/" with
					// Content-Type application/octet-stream because serve-static
					// overwrites the MIME header that Orator sets.  Add an
					// explicit redirect so "/" always loads /index.html which is
					// served with the correct text/html content type.
					this._OratorServer.get('/',
						function (pRequest, pResponse, fNext)
						{
							pResponse.redirect('/index.html', fNext);
						});

					this._Orator.addStaticRoute(tmpResolvedPath, 'index.html', '/*');
				}
				return fNext();
			}.bind(this));

		tmpAnticipate.anticipate(
			function (fNext)
			{
				this.log.info(`Starting Ultravisor Orator API Server on port ${this.fable.settings.APIServerPort}`);
				this._Orator.startService(fNext);
			}.bind(this));

		tmpAnticipate.wait(
			function (pError)
			{
				if (pError)
				{
					this.log.info(`Error starting Ultravisor API Server: ${pError}`, pError);
					return fCallback(pError);
				}
				this.log.info(`Ultravisor Orator API Server started successfully.`);

				// Attach WebSocket server for real-time execution events
				this._initializeWebSocket();

				return fCallback();
			}.bind(this));
	}

	// ====================================================================
	// WebSocket Server for Execution Events
	// ====================================================================

	/**
	 * Whether a WebSocket connection may subscribe to consumer event streams
	 * (execution + queue).  Those streams expose operational data, so in
	 * secured (non-promiscuous) mode they require a valid session — captured
	 * from the cookie/token on the HTTP upgrade (pWebSocket._Authenticated).
	 * In promiscuous mode every connection may subscribe (unchanged).
	 *
	 * This is the WebSocket half of the HTTP auth gate, keyed off the same
	 * _isSecuredMode().  Beacons are unaffected: they never send
	 * Subscribe/QueueSubscribe — they authenticate at the frame level
	 * (BeaconRegister + join-secret admission), which this does not touch.
	 */
	_wsConsumerAuthorized(pWebSocket)
	{
		if (!this._isSecuredMode())
		{
			return true;
		}
		return !!(pWebSocket && pWebSocket._Authenticated);
	}

	/**
	 * Reject an unauthenticated consumer subscription: emit an auth-required
	 * control frame on the requested stream ('execution' | 'queue'), then
	 * close the socket with 1008 (policy violation) — the WS analogue of the
	 * HTTP gate's 401.
	 */
	_rejectWSUnauthenticatedSubscription(pWebSocket, pStream)
	{
		try
		{
			pWebSocket.send(JSON.stringify(
			{
				EventType: (pStream === 'queue') ? 'queue.auth_required' : 'execution.auth_required',
				Error: 'Authentication required.',
				LoggedIn: false
			}));
		}
		catch (pErr) { /* socket already dying */ }
		try { pWebSocket.close(1008, 'Authentication required'); }
		catch (pErr) { /* ignore */ }
	}

	/**
	 * Initialize a WebSocket server on the same HTTP server used by Restify.
	 * Clients connect and subscribe to a RunHash to receive real-time
	 * execution events (TaskStart, TaskComplete, TaskError, ExecutionComplete).
	 */
	_initializeWebSocket()
	{
		// The Restify server exposes the underlying Node.js http.Server
		let tmpHTTPServer = this._OratorServer.server.server;

		if (!tmpHTTPServer)
		{
			this.log.warn('Ultravisor WebSocket: could not access underlying HTTP server; WebSocket disabled.');
			return;
		}

		// maxPayload: at 250K-row scale a typed-op State edge ships
		// ~40-60 MB JSON over a single WS frame. The `ws` library's
		// default of 100 MB is silently violated by larger payloads,
		// throwing RangeError("Max payload size exceeded") which crashes
		// the UV process under restart-loop pressure. Default raised to
		// 256 MB; override via env UltravisorWebSocketMaxPayloadMB so an
		// operator can dial it up further without recompiling.
		let tmpMaxPayloadMB = parseInt(process.env.UltravisorWebSocketMaxPayloadMB, 10);
		if (!Number.isFinite(tmpMaxPayloadMB) || tmpMaxPayloadMB <= 0) tmpMaxPayloadMB = 256;
		this._WebSocketServer = new libWebSocket.Server(
			{
				noServer: true,
				maxPayload: tmpMaxPayloadMB * 1024 * 1024
			});

		// Handle HTTP upgrade requests for WebSocket
		tmpHTTPServer.on('upgrade',
			function (pRequest, pSocket, pHead)
			{
				this._WebSocketServer.handleUpgrade(pRequest, pSocket, pHead,
					function (pWebSocket)
					{
						// Capture the session cookie from the HTTP upgrade
						// request and pin it to the resulting WebSocket so
						// downstream handlers (specifically _completeBeacon-
						// WSRegister) can pass it to registerBeacon. Without
						// this, WS-registered beacons always have
						// SessionID: null even when the client authenticated
						// via /1.0/Authenticate before the WS upgrade — only
						// the HTTP register path was propagating the session.
						// Symptoms: UI's beacon-list view filters by session
						// and hides the unbound beacon; deauth doesn't reach
						// it; per-session work-routing doesn't apply.
						let tmpUpgradeSession = null;
						try
						{
							if (this._OratorAuth && typeof this._OratorAuth.getSessionForRequest === 'function')
							{
								tmpUpgradeSession = this._OratorAuth.getSessionForRequest(pRequest);
							}
						}
						catch (pErr) { /* best-effort — never block the upgrade on auth lookup */ }
						pWebSocket._UpgradeSessionID = (tmpUpgradeSession && tmpUpgradeSession.SessionID) || null;
						// Pin whether a *valid* session (real cookie/token, not
						// anonymous) was presented on the upgrade.  The WS
						// consumer gate (_wsConsumerAuthorized) uses this to
						// require credentials for event-stream subscriptions when
						// the UV is secured.  We never block the upgrade itself —
						// beacons authenticate at the frame level (BeaconRegister
						// + join-secret admission), so gating must be per-frame.
						pWebSocket._Authenticated = !!(tmpUpgradeSession
							&& tmpUpgradeSession.SessionID
							&& tmpUpgradeSession.SessionID !== 'anonymous'
							&& !tmpUpgradeSession.Anonymous);
						// The logged-in user behind the upgrade, for
						// UltravisorBeaconJoinViaSession admission.
						pWebSocket._UpgradeSession = pWebSocket._Authenticated ? tmpUpgradeSession : null;
						this._WebSocketServer.emit('connection', pWebSocket, pRequest);
					}.bind(this));
			}.bind(this));

		// Handle new WebSocket connections
		this._WebSocketServer.on('connection',
			function (pWebSocket)
			{
				pWebSocket._SubscribedRunHash = null;

				pWebSocket.on('message',
					function (pMessage, pIsBinary)
					{
						// Handle binary frames (result file uploads)
						if (pIsBinary && pWebSocket._PendingUpload)
						{
							let tmpUpload = pWebSocket._PendingUpload;
							pWebSocket._PendingUpload = null;

							let tmpBuffer = Buffer.isBuffer(pMessage) ? pMessage : Buffer.from(pMessage);
							let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
							if (tmpCoordinator)
							{
								let tmpResult = tmpCoordinator.recordResultUpload(tmpUpload.WorkItemHash, tmpUpload.OutputFilename, tmpBuffer);
								pWebSocket.send(JSON.stringify({
									Action: 'WorkResultUploadAck',
									WorkItemHash: tmpUpload.WorkItemHash,
									Success: !!tmpResult
								}));
							}
							return;
						}

						let tmpData;
						try
						{
							tmpData = JSON.parse(pMessage);
						}
						catch (pError)
						{
							return;
						}

						if (tmpData.Action === 'Subscribe' && tmpData.RunHash)
						{
							// Auth gate: in secured mode an execution-event
							// subscription requires a valid session on the
							// connection.  Beacons never send this frame.
							if (!this._wsConsumerAuthorized(pWebSocket))
							{
								this._rejectWSUnauthenticatedSubscription(pWebSocket, 'execution');
								return;
							}
							// --- Execution event subscription (web UI) ---
							//
							// Mirrors the QueueSubscribe resync protocol:
							// callers that pass LastEventGUID get a
							// replay block (replay_begin / events after
							// that GUID, in order / replay_complete).
							// Callers that pass null/omit get today's
							// behavior — subscribe and resume the live
							// feed. If LastEventGUID isn't in our
							// per-run buffer (gap older than the buffer
							// or run finalized + dropped after grace),
							// emit execution.reset so the client falls
							// back to /Manifest/:RunHash.
							this._unsubscribeClient(pWebSocket);
							pWebSocket._SubscribedRunHash = tmpData.RunHash;

							if (!this._WebSocketSubscriptions[tmpData.RunHash])
							{
								this._WebSocketSubscriptions[tmpData.RunHash] = new Set();
							}
							this._WebSocketSubscriptions[tmpData.RunHash].add(pWebSocket);

							let tmpLastGUID = tmpData.LastEventGUID || null;
							if (tmpLastGUID)
							{
								let tmpIdx = this._findManifestEventIndex(
									tmpData.RunHash, tmpLastGUID);
								if (tmpIdx < 0)
								{
									this._sendManifestControlFrame(pWebSocket,
										'execution.reset', tmpData.RunHash,
										{ Reason: 'history-too-old', LastEventGUID: tmpLastGUID });
								}
								else
								{
									let tmpBuf = this._ManifestEventBuffers.get(tmpData.RunHash) || [];
									let tmpReplay = tmpBuf.slice(tmpIdx + 1);
									this._sendManifestControlFrame(pWebSocket,
										'execution.replay_begin', tmpData.RunHash,
										{ FromGUID: tmpLastGUID, Count: tmpReplay.length });
									for (let i = 0; i < tmpReplay.length; i++)
									{
										this._sendManifestEnvelope(pWebSocket, tmpReplay[i]);
									}
									let tmpThrough = tmpReplay.length
										? tmpReplay[tmpReplay.length - 1].EventGUID
										: tmpLastGUID;
									this._sendManifestControlFrame(pWebSocket,
										'execution.replay_complete', tmpData.RunHash,
										{ ThroughGUID: tmpThrough, Count: tmpReplay.length });
								}
							}
						}
						else if (tmpData.Action === 'Unsubscribe')
						{
							this._unsubscribeClient(pWebSocket);
						}
						else if (tmpData.Action === 'BeaconRegister')
						{
							// --- Beacon registration over WebSocket ---
							this._handleBeaconWSRegister(pWebSocket, tmpData);
						}
						else if (tmpData.Action === 'BeaconHeartbeat')
						{
							this._handleBeaconWSHeartbeat(tmpData, pWebSocket);
						}
						else if (tmpData.Action === 'WorkComplete')
						{
							this._handleBeaconWSWorkComplete(tmpData, pWebSocket);
						}
						else if (tmpData.Action === 'WorkError')
						{
							this._handleBeaconWSWorkError(tmpData, pWebSocket);
						}
						else if (tmpData.Action === 'WorkProgress')
						{
							this._handleBeaconWSWorkProgress(tmpData, pWebSocket);
						}
						else if (tmpData.Action === 'WorkCancelAck')
						{
							this._handleBeaconWSWorkCancelAck(tmpData, pWebSocket);
						}
						else if (tmpData.Action === 'WorkCanceled')
						{
							this._handleBeaconWSWorkCanceled(tmpData, pWebSocket);
						}
						else if (tmpData.Action === 'WorkResultUpload')
						{
							// Expect the next binary frame to be the file data.
							// The identity check runs here, at the naming frame,
							// so an unauthorized socket never arms _PendingUpload
							// and its following binary frame is ignored.
							if (this._wsWorkFrameAuthorized(pWebSocket, tmpData.WorkItemHash, 'WorkResultUpload'))
							{
								pWebSocket._PendingUpload = {
									WorkItemHash: tmpData.WorkItemHash,
									OutputFilename: tmpData.OutputFilename,
									OutputSize: tmpData.OutputSize
								};
								this.log.info(`[Coordinator] WS: expecting binary upload for [${tmpData.WorkItemHash}] filename=${tmpData.OutputFilename} size=${tmpData.OutputSize}`);
							}
						}
						else if (tmpData.Action === 'Deregister')
						{
							this._handleBeaconWSDeregister(pWebSocket, tmpData);
						}
						else if (tmpData.Action === 'QueueSubscribe')
						{
							// Auth gate: in secured mode a queue-event
							// subscription requires a valid session on the
							// connection.  Beacons never send this frame.
							if (!this._wsConsumerAuthorized(pWebSocket))
							{
								this._rejectWSUnauthenticatedSubscription(pWebSocket, 'queue');
								return;
							}
							// QueueSubscribe doubles as a resync request:
							// callers that pass LastEventGUID get a
							// replay block (replay_begin / events after
							// that GUID, in order / replay_complete) BEFORE
							// the live summary push. Callers that pass
							// null (or omit it) get today's behavior — a
							// fresh summary with no replay.
							//
							// If the requested LastEventGUID isn't in our
							// ring buffer (gap older than the buffer,
							// process restarted, etc.), we emit
							// queue.reset so the client falls back to a
							// REST snapshot. The persistence-beacon
							// fallback for deeper history is the
							// bootstrap-flush task's territory.
							this._QueueSubscribers.add(pWebSocket);
							pWebSocket._QueueSubscribed = true;
							let tmpLastGUID = tmpData.LastEventGUID || null;
							if (tmpLastGUID)
							{
								let tmpIdx = this._findQueueEventIndex(tmpLastGUID);
								if (tmpIdx < 0)
								{
									// TODO(bootstrap-flush): before giving up,
									// query the queue persistence beacon for
									// events after pGUID and emit them here.
									// Today the in-process ring is the only
									// tier, so a miss = reset.
									this._sendQueueControlFrame(pWebSocket,
										'queue.reset',
										{ Reason: 'history-too-old', LastEventGUID: tmpLastGUID });
								}
								else
								{
									let tmpReplay = this._QueueEventBuffer.slice(tmpIdx + 1);
									this._sendQueueControlFrame(pWebSocket,
										'queue.replay_begin',
										{ FromGUID: tmpLastGUID, Count: tmpReplay.length });
									for (let i = 0; i < tmpReplay.length; i++)
									{
										this._sendQueueEnvelope(pWebSocket, tmpReplay[i]);
									}
									let tmpThrough = tmpReplay.length
										? tmpReplay[tmpReplay.length - 1].EventGUID
										: tmpLastGUID;
									this._sendQueueControlFrame(pWebSocket,
										'queue.replay_complete',
										{ ThroughGUID: tmpThrough, Count: tmpReplay.length });
								}
							}
							// Send current summary immediately so the UI
							// doesn't wait a full tick to populate. Stamp
							// it through the same envelope path so
							// LastEventGUID tracking on the client stays
							// monotone.
							let tmpSched = this._getService('UltravisorBeaconScheduler');
							if (tmpSched && typeof tmpSched.summarize === 'function')
							{
								try
								{
									let tmpSummaryEnv = this._stampQueueEvent(
										'queue.summary', tmpSched.summarize());
									this._sendQueueEnvelope(pWebSocket, tmpSummaryEnv);
								}
								catch (pErr) { /* ignore */ }
							}
						}
						else if (tmpData.Action === 'QueueUnsubscribe')
						{
							this._QueueSubscribers.delete(pWebSocket);
							pWebSocket._QueueSubscribed = false;
						}
					}.bind(this));

				pWebSocket.on('close',
					function ()
					{
						this._unsubscribeClient(pWebSocket);
						this._cleanupBeaconWS(pWebSocket);
						this._QueueSubscribers.delete(pWebSocket);
					}.bind(this));
			}.bind(this));

		// Register an execution event listener on the manifest service
		let tmpManifestService = this._getService('UltravisorExecutionManifest');
		if (tmpManifestService)
		{
			tmpManifestService.addExecutionEventListener(
				this._onExecutionEvent.bind(this));
		}

		// Register the push handler on the beacon coordinator so it can
		// push work items directly to WebSocket-connected beacons
		let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
		if (tmpCoordinator)
		{
			tmpCoordinator.setWorkItemPushHandler(
				this.pushWorkItemToBeacon.bind(this));
			tmpCoordinator.setCancelPushHandler(
				this.pushCancelToBeacon.bind(this));
		}

		// Wire the scheduler's broadcast hook to the queue.* WebSocket topic.
		// Phase 3: interpose the Observer so every queue.* topic flows
		// through ObserverPolicy classification before it fans out.
		// The Observer keeps the legacy contract (calls _broadcastQueueTopic
		// upstream) so existing clients see the same envelopes.
		let tmpScheduler = this._getService('UltravisorBeaconScheduler');
		let tmpObserver = this._getService('UltravisorObserver');
		if (tmpScheduler && typeof tmpScheduler.setBroadcastHandler === 'function')
		{
			if (tmpObserver && typeof tmpObserver.setUpstreamBroadcast === 'function')
			{
				tmpObserver.setUpstreamBroadcast(this._broadcastQueueTopic.bind(this));
				tmpObserver.setObserverBroadcastHandler(this._broadcastQueueTopic.bind(this));
				tmpScheduler.setBroadcastHandler(tmpObserver.handleQueueBroadcast.bind(tmpObserver));
			}
			else
			{
				tmpScheduler.setBroadcastHandler(this._broadcastQueueTopic.bind(this));
			}
		}

		// Subscribe the Observer to manifest execution events so it can
		// roll up Stalled / Failed runs into RecentTerminal.
		if (tmpManifestService && tmpObserver
			&& typeof tmpObserver.handleExecutionEvent === 'function')
		{
			tmpManifestService.addExecutionEventListener(
				tmpObserver.handleExecutionEvent.bind(tmpObserver));
		}

		// Phase 5 — wire the Timeline aggregator's broadcast tap +
		// manifest listener. The aggregator buffers + flushes via Meadow;
		// it doesn't interpose on the broadcast path or the WS fan-out.
		let tmpTimelineAgg = this._getService('UltravisorTimelineAggregator');
		if (tmpTimelineAgg)
		{
			if (typeof tmpTimelineAgg.handleQueueBroadcast === 'function')
			{
				this.addBroadcastTap(tmpTimelineAgg.handleQueueBroadcast.bind(tmpTimelineAgg));
			}
			if (tmpManifestService && typeof tmpTimelineAgg.handleExecutionEvent === 'function')
			{
				tmpManifestService.addExecutionEventListener(
					tmpTimelineAgg.handleExecutionEvent.bind(tmpTimelineAgg));
			}
		}

		this.log.info('Ultravisor WebSocket: execution event WebSocket server initialized.');
	}

	/**
	 * Stamp a queue topic payload with an envelope and (when replayable)
	 * append it to the ring buffer. Returns the wire envelope so callers
	 * can serialize once and reuse the same frame for live + replay.
	 *
	 * The envelope shape is:
	 *   { Topic, Payload, EventGUID, Seq, EmittedAt }
	 *
	 * EventGUID is the durable identity (UUID v4); Seq is a per-process
	 * monotonic ordering hint that resets on restart and so cannot be
	 * trusted for dedup.
	 */
	_stampQueueEvent(pTopic, pPayload)
	{
		this._QueueEventSeq += 1;
		let tmpEnvelope =
		{
			Topic: pTopic,
			Payload: pPayload,
			EventGUID: libCrypto.randomUUID(),
			Seq: this._QueueEventSeq,
			EmittedAt: new Date().toISOString()
		};
		if (this._isReplayableQueueTopic(pTopic))
		{
			this._QueueEventBuffer.push(tmpEnvelope);
			if (this._QueueEventBuffer.length > this._QueueEventBufferCap)
			{
				this._QueueEventBuffer.splice(
					0, this._QueueEventBuffer.length - this._QueueEventBufferCap);
			}
		}
		return tmpEnvelope;
	}

	/**
	 * Fan out a queue.* topic payload to all subscribed WebSocket
	 * clients. Stamps the envelope first so the live feed and the
	 * replay buffer carry the same frame shape.
	 *
	 * @param {string} pTopic - e.g. "queue.enqueued" / "queue.dispatched" / ...
	 * @param {object} pPayload - topic-specific JSON body
	 */
	_broadcastQueueTopic(pTopic, pPayload)
	{
		// Always stamp — even if no current subscribers — so the buffer
		// captures history that a future reconnect can replay against.
		let tmpEnvelope = this._stampQueueEvent(pTopic, pPayload);

		// Phase 4 — Pillar 3: notify HTTP long-poll waiters before WS
		// fan-out so a polling subscriber gets near-WS latency. The
		// drainOnBroadcast handler resolves any waiter whose SinceGUID
		// is now satisfiable from the ring; everyone else stays asleep
		// until either timeout or a later broadcast wakes them.
		if (this._isReplayableQueueTopic(pTopic))
		{
			let tmpLP = this._getService('UltravisorLongPollManager');
			if (tmpLP)
			{
				try
				{
					tmpLP.drainOnBroadcast('queue', this._QueueEventBuffer,
						(pGUID) => this._findQueueEventIndex(pGUID));
					if (pTopic && pTopic.indexOf('observer.') === 0)
					{
						tmpLP.drainOnBroadcast('observer', this._QueueEventBuffer,
							(pGUID) => this._findQueueEventIndex(pGUID));
					}
				}
				catch (pErr) { /* best effort */ }
			}

			// Phase 5 — broadcast taps + timeline waiters.
			if (this._BroadcastTaps && this._BroadcastTaps.size > 0)
			{
				this._BroadcastTaps.forEach(function (fTap)
				{
					try { fTap(tmpEnvelope); } catch (pErr) { /* best effort */ }
				});
			}
			if (this._TimelineWaiters && this._TimelineWaiters.size > 0)
			{
				this._drainTimelineWaiters();
			}
		}

		if (!this._QueueSubscribers || this._QueueSubscribers.size === 0) return;
		let tmpMessage = JSON.stringify(tmpEnvelope);
		this._QueueSubscribers.forEach(
			function (pClient)
			{
				if (pClient.readyState === libWebSocket.OPEN)
				{
					try { pClient.send(tmpMessage); }
					catch (pErr) { /* best effort */ }
				}
			});
	}

	/**
	 * Send a stamped envelope to a single subscriber. Used by the
	 * replay path so the catch-up frames carry the same shape (and
	 * the same EventGUID) as the originals on the live feed.
	 */
	_sendQueueEnvelope(pClient, pEnvelope)
	{
		if (!pClient || pClient.readyState !== libWebSocket.OPEN) return;
		try { pClient.send(JSON.stringify(pEnvelope)); }
		catch (pErr) { /* best effort */ }
	}

	/**
	 * Emit a control frame (replay_begin / replay_complete / reset) to
	 * a single subscriber. Stamps the envelope so the wire shape is
	 * uniform, but skips the ring buffer per `_isReplayableQueueTopic`.
	 */
	_sendQueueControlFrame(pClient, pTopic, pPayload)
	{
		let tmpEnvelope = this._stampQueueEvent(pTopic, pPayload || {});
		this._sendQueueEnvelope(pClient, tmpEnvelope);
	}

	/**
	 * Stamp an execution event with the resync envelope (EventGUID,
	 * Seq, EmittedAt) and append it to the per-run buffer when the
	 * type is replayable. Returns the wire envelope so callers can
	 * broadcast the same frame to live subscribers.
	 *
	 * Per-run Seq is monotonic within a single run only; different
	 * runs have independent counters. EventGUID is globally unique
	 * (UUID v4) and is what survives across process restarts as the
	 * dedup key.
	 */
	_stampManifestEvent(pEventType, pRunHash, pData)
	{
		let tmpSeq = (this._ManifestEventSeqs.get(pRunHash) || 0) + 1;
		this._ManifestEventSeqs.set(pRunHash, tmpSeq);
		let tmpEnvelope =
		{
			EventType: pEventType,
			RunHash: pRunHash,
			Data: pData,
			EventGUID: libCrypto.randomUUID(),
			Seq: tmpSeq,
			EmittedAt: new Date().toISOString()
		};
		if (this._isReplayableExecutionEventType(pEventType))
		{
			let tmpBuf = this._ManifestEventBuffers.get(pRunHash);
			if (!tmpBuf)
			{
				tmpBuf = [];
				this._ManifestEventBuffers.set(pRunHash, tmpBuf);
			}
			tmpBuf.push(tmpEnvelope);
			if (tmpBuf.length > this._ManifestEventBufferCapPerRun)
			{
				tmpBuf.splice(0, tmpBuf.length - this._ManifestEventBufferCapPerRun);
			}
		}
		return tmpEnvelope;
	}

	/**
	 * Send a stamped envelope to a single subscriber. Used by both the
	 * live broadcast and the replay path.
	 */
	_sendManifestEnvelope(pClient, pEnvelope)
	{
		if (!pClient || pClient.readyState !== libWebSocket.OPEN) return;
		try { pClient.send(JSON.stringify(pEnvelope)); }
		catch (pErr) { /* best effort */ }
	}

	/**
	 * Emit a control frame (execution.replay_begin / replay_complete /
	 * reset) to a single subscriber. Stamped through the same envelope
	 * path so wire shape is uniform; gated out of the buffer by
	 * _isReplayableExecutionEventType.
	 */
	_sendManifestControlFrame(pClient, pEventType, pRunHash, pData)
	{
		let tmpEnvelope = this._stampManifestEvent(pEventType, pRunHash, pData || {});
		this._sendManifestEnvelope(pClient, tmpEnvelope);
	}

	/**
	 * Schedule a per-run buffer cleanup. Called once we see the
	 * terminal ExecutionComplete event for a run; the buffer survives
	 * the grace period so a subscriber that reconnects shortly after
	 * the run finishes can still pull the full event log.
	 *
	 * Re-arming is idempotent: if a cleanup is already scheduled (e.g.
	 * because of an earlier near-terminal event we treated as
	 * "probably the end"), the existing timer is replaced with a fresh
	 * one. Active runs that haven't finished never have a timer, so
	 * their buffers grow until ExecutionComplete arrives.
	 *
	 * Assumption: every run that emits any execution event also emits
	 * exactly one terminal ExecutionComplete. UltravisorExecutionManifest
	 * funnels success/error/abandon through finalizeExecution which
	 * unconditionally emits ExecutionComplete, so this holds. If a
	 * future code path bypasses finalizeExecution, that run's buffer
	 * will not be cleaned up — at which point either route the new
	 * code path through finalizeExecution, or add a periodic GC pass
	 * that drops buffers idle for >> _ManifestEventGracePeriodMs.
	 */
	_scheduleManifestBufferCleanup(pRunHash)
	{
		if (!pRunHash) return;
		let tmpExisting = this._ManifestEventCleanupTimers.get(pRunHash);
		if (tmpExisting) clearTimeout(tmpExisting);
		let tmpHandle = setTimeout(() =>
		{
			this._ManifestEventBuffers.delete(pRunHash);
			this._ManifestEventSeqs.delete(pRunHash);
			this._ManifestEventCleanupTimers.delete(pRunHash);
		}, this._ManifestEventGracePeriodMs);
		if (tmpHandle && typeof tmpHandle.unref === 'function')
		{
			tmpHandle.unref();
		}
		this._ManifestEventCleanupTimers.set(pRunHash, tmpHandle);
	}

	/**
	 * Handle an execution event from the manifest service: stamp the
	 * envelope (always — buffer captures history even when no live
	 * subscribers), then broadcast to subscribers of that RunHash.
	 *
	 * @param {string} pEventType - The event type (TaskStart, TaskComplete, ...).
	 * @param {string} pRunHash - The execution run hash.
	 * @param {object} pEventData - The event data.
	 */
	_onExecutionEvent(pEventType, pRunHash, pEventData)
	{
		// Always stamp so the buffer captures history a future
		// reconnect can replay against. Subscribers may be zero
		// today and present tomorrow.
		let tmpEnvelope = this._stampManifestEvent(pEventType, pRunHash, pEventData);

		let tmpSubscribers = this._WebSocketSubscriptions[pRunHash];
		if (tmpSubscribers && tmpSubscribers.size > 0)
		{
			let tmpMessage = JSON.stringify(tmpEnvelope);
			tmpSubscribers.forEach(
				function (pClient)
				{
					if (pClient.readyState === libWebSocket.OPEN)
					{
						pClient.send(tmpMessage);
					}
				});
		}

		// Terminal event: arm the per-run buffer cleanup grace timer
		// and drop the live-subscriber set (subscribers reconnecting
		// during the grace window will still get a fresh subscription
		// + replay of the recorded buffer). The buffer itself is
		// preserved until the timer fires.
		if (pEventType === 'ExecutionComplete')
		{
			this._scheduleManifestBufferCleanup(pRunHash);
			delete this._WebSocketSubscriptions[pRunHash];
		}
	}

	/**
	 * Unsubscribe a WebSocket client from its current run.
	 *
	 * @param {WebSocket} pWebSocket - The client to unsubscribe.
	 */
	_unsubscribeClient(pWebSocket)
	{
		let tmpRunHash = pWebSocket._SubscribedRunHash;

		if (tmpRunHash && this._WebSocketSubscriptions[tmpRunHash])
		{
			this._WebSocketSubscriptions[tmpRunHash].delete(pWebSocket);

			if (this._WebSocketSubscriptions[tmpRunHash].size === 0)
			{
				delete this._WebSocketSubscriptions[tmpRunHash];
			}
		}

		pWebSocket._SubscribedRunHash = null;
	}

	// ====================================================================
	// WebSocket Beacon Handlers
	// ====================================================================

	/**
	 * UltravisorHTTPBeaconAdmission, read per request: whether HTTP POST
	 * /Beacon/Register runs the join admission the WebSocket path runs.
	 *
	 *   unset, false, null or 'off' - no admission check, exactly as before.
	 *   'audit'                     - register as before, and log a register
	 *                                 that 'enforce' would refuse.
	 *   'enforce' or true           - a register must pass admission.
	 *
	 * Strings are matched after trimming, ignoring case. Anything else means
	 * 'off', with a warning. It only matters when UltravisorNonPromiscuous is
	 * true, because admission admits every beacon otherwise. The effective
	 * mode is logged once per distinct setting; an unset key logs nothing.
	 *
	 * @returns {string} 'off', 'audit' or 'enforce'
	 */
	_httpBeaconAdmissionMode()
	{
		let tmpConfig = (this.fable && this.fable.ProgramConfiguration) || {};
		let tmpValue = tmpConfig.UltravisorHTTPBeaconAdmission;
		if (tmpValue === undefined)
		{
			return 'off';
		}

		let tmpMode = null;
		if (tmpValue === true)
		{
			tmpMode = 'enforce';
		}
		else if (tmpValue === false || tmpValue === null)
		{
			tmpMode = 'off';
		}
		else if (typeof tmpValue === 'string')
		{
			let tmpText = tmpValue.trim().toLowerCase();
			if (tmpText === 'off' || tmpText === 'audit' || tmpText === 'enforce')
			{
				tmpMode = tmpText;
			}
		}

		let tmpLogKey = JSON.stringify(tmpValue) + '|' + !!tmpConfig.UltravisorNonPromiscuous;
		if (this._HTTPBeaconAdmissionLogKey !== tmpLogKey)
		{
			this._HTTPBeaconAdmissionLogKey = tmpLogKey;
			if (tmpMode === null)
			{
				this.log.warn(`[Admission] UltravisorHTTPBeaconAdmission=${JSON.stringify(tmpValue)} is not "off", "audit", "enforce" or true; HTTP beacon registration is not admission-checked.`);
			}
			else
			{
				this.log.info(`[Admission] HTTP beacon registration admission: ${tmpMode}.`);
			}
			if ((tmpMode === 'audit' || tmpMode === 'enforce') && !tmpConfig.UltravisorNonPromiscuous)
			{
				this.log.warn(`[Admission] UltravisorHTTPBeaconAdmission=${tmpMode} has no effect: UltravisorNonPromiscuous is not set, so admission admits every beacon.`);
			}
		}
		return tmpMode || 'off';
	}

	/**
	 * HTTP POST /Beacon/Register. With UltravisorHTTPBeaconAdmission unset
	 * or 'off', this runs the same statements the inline route ran before.
	 */
	_handleBeaconHTTPRegister(pRequest, pResponse, fNext)
	{
		let tmpSession = this._requireSession(pRequest, pResponse, fNext);
		if (!tmpSession) { return; }

		let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
		if (!tmpCoordinator)
		{
			pResponse.send(500, { Error: 'BeaconCoordinator service not available.' });
			return fNext();
		}

		let tmpBody = pRequest.body || {};
		if (!tmpBody.Name || !tmpBody.Capabilities)
		{
			pResponse.send(400, { Error: 'Name and Capabilities are required.' });
			return fNext();
		}

		let fRegister = (fDone) =>
		{
			let tmpBeacon = tmpCoordinator.registerBeacon(tmpBody, tmpSession.SessionID);
			let tmpObsForReg = this._getService('UltravisorObserver');
			if (tmpObsForReg)
			{
				try { tmpObsForReg.onBeaconRegistered(tmpBeacon); }
				catch (pErr) { /* best effort */ }
			}
			pResponse.send(tmpBeacon);
			return (fDone || fNext)();
		};

		let tmpMode = this._httpBeaconAdmissionMode();
		if (tmpMode === 'off')
		{
			return fRegister();
		}
		if (tmpMode === 'audit')
		{
			let tmpReturn = fRegister();
			this._auditHTTPBeaconAdmission(tmpBody, tmpSession);
			return tmpReturn;
		}

		// 'enforce'. Refused: 403 with the reason. The auth beacon bridge
		// reports a timeout as not allowed, so an auth beacon that is down or
		// slow also comes back 403, with the timeout as the reason. 503 only
		// when admission itself fails. Never 401: ultravisor-beacon reads 401
		// as an expired session and re-authenticates in a loop. The callback
		// runs inside a promise, where a throw would go unseen, so a failure
		// to register still answers, and fNext runs exactly once.
		let tmpName = JSON.stringify(String(tmpBody.Name));
		let tmpFinished = false;
		let fFinishOnce = () =>
		{
			if (tmpFinished) { return; }
			tmpFinished = true;
			return fNext();
		};
		this._admitBeaconForRegistration(tmpBody, (pError, pAdmitted, pRejectReason) =>
		{
			if (tmpFinished)
			{
				return;
			}
			if (pError)
			{
				this.log.warn(`Ultravisor HTTP: beacon ${tmpName} admission errored: ${pError.message || pError}`);
				pResponse.send(503, { Error: 'Beacon admission check failed', Reason: String(pError.message || pError) });
				return fFinishOnce();
			}
			if (!pAdmitted)
			{
				this.log.warn(`Ultravisor HTTP: beacon ${tmpName} rejected by admission gate: ${pRejectReason || 'denied'}`);
				pResponse.send(403, { Error: 'Beacon admission denied', Reason: pRejectReason || 'Beacon admission denied' });
				return fFinishOnce();
			}
			try
			{
				return fRegister(fFinishOnce);
			}
			catch (pRegisterError)
			{
				this.log.error(`Ultravisor HTTP: registering beacon ${tmpName} failed: ${pRegisterError.message || pRegisterError}`);
				if (!pResponse.headersSent)
				{
					pResponse.send(500, { Error: 'Beacon registration failed' });
				}
				return fFinishOnce();
			}
		}, tmpSession);
	}

	/**
	 * UltravisorHTTPBeaconAdmission 'audit': the register has already been
	 * answered as before. Run admission in the background and log a register
	 * that 'enforce' would refuse, once per beacon Name until it passes.
	 */
	_auditHTTPBeaconAdmission(pBody, pSession)
	{
		let tmpName = String(pBody.Name);
		this._admitBeaconForRegistration(pBody, (pError, pAdmitted, pRejectReason) =>
		{
			this._HTTPBeaconAdmissionAudited = this._HTTPBeaconAdmissionAudited || {};
			if (!pError && pAdmitted)
			{
				delete this._HTTPBeaconAdmissionAudited[tmpName];
				return;
			}
			if (this._HTTPBeaconAdmissionAudited[tmpName])
			{
				return;
			}
			this._HTTPBeaconAdmissionAudited[tmpName] = true;
			let tmpReason = pError ? (pError.message || String(pError)) : (pRejectReason || 'denied');
			this.log.warn(`[Admission:audit] HTTP /Beacon/Register for ${JSON.stringify(tmpName)} would be refused under UltravisorHTTPBeaconAdmission=enforce: ${tmpReason}`);
		}, pSession);
	}

	/**
	 * Handle a beacon registration over WebSocket.
	 * Registers the beacon via the coordinator and maps its WebSocket.
	 */
	_handleBeaconWSRegister(pWebSocket, pData)
	{
		let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
		if (!tmpCoordinator)
		{
			return;
		}

		// Non-promiscuous-mode admission gate. In default (promiscuous)
		// mode the lambda below resolves true synchronously; in non-
		// promiscuous mode it dispatches to the auth beacon and resolves
		// asynchronously. Either way, registration only proceeds when
		// allowed.
		this._admitBeaconForRegistration(pData, (pError, pAdmitted, pRejectReason) =>
		{
			if (pError)
			{
				this.log.warn(`Ultravisor WebSocket: beacon "${pData.Name}" admission errored: ${pError.message || pError}`);
				this._rejectBeaconJoin(pWebSocket, 'Admission check failed: ' + (pError.message || pError));
				return;
			}
			if (!pAdmitted)
			{
				this.log.warn(`Ultravisor WebSocket: beacon "${pData.Name}" rejected by admission gate: ${pRejectReason || 'denied'}`);
				this._rejectBeaconJoin(pWebSocket, pRejectReason || 'Beacon admission denied');
				return;
			}
			this._completeBeaconWSRegister(pWebSocket, pData, tmpCoordinator);
		}, pWebSocket._UpgradeSession || null);
	}

	/**
	 * Finish a WS beacon registration after the admission gate has
	 * passed. Split out from _handleBeaconWSRegister so the gate can
	 * short-circuit cleanly without nesting the success path inside
	 * a callback that's also responsible for failure handling.
	 */
	_completeBeaconWSRegister(pWebSocket, pData, pCoordinator)
	{
		// UltravisorBeaconWSFrameIdentity=socket only; skipped when it is
		// unset. Admission can finish after the socket has closed, or after
		// the beacon sent Deregister on it (dropped then, because the socket
		// had no registration to name). Binding it now would reclaim the
		// record to Online with no live socket behind it.
		if (this._wsFrameIdentityMode() === 'socket'
			&& (pWebSocket._DeregisterRequested || pWebSocket.readyState !== libWebSocket.OPEN))
		{
			this._abandonLateWSRegister(pWebSocket, pData, pCoordinator);
			return;
		}

		// Diagnostic: log what we RECEIVED from the client before forwarding
		// to registerBeacon. If the client sent HostID but we're storing null,
		// this log line pins down exactly where the drop happens (client vs
		// server). Gated on LogNoisiness>=2 to stay quiet in production.
		let tmpNoisy = (this.fable && this.fable.LogNoisiness) || 0;
		if (tmpNoisy >= 2)
		{
			this.log.info(`[WSRegister] received from client: Name=${pData.Name} HostID=${pData.HostID || '(none)'} SharedMounts=${JSON.stringify(pData.SharedMounts || [])} Ops=${(pData.Operations || []).length}`);
		}

		// IMPORTANT: this enumeration must include every field the coordinator
		// cares about, including HostID and SharedMounts (used by the shared-fs
		// reachability auto-detect). Forgetting to forward a field here means
		// the WebSocket-registered beacon record will have that field set to
		// null/empty in the coordinator, even though the client sent the value.
		//
		// pWebSocket._UpgradeSessionID was captured at HTTP-upgrade time
		// (see tmpHTTPServer.on('upgrade') above). Passing it through pairs
		// the beacon record with the user session that authenticated the
		// upgrade — matches what the HTTP /Beacon/Register path does and
		// is what the UI's beacon-list view + session-scoped routes rely on.
		let tmpBeacon = pCoordinator.registerBeacon({
			Name: pData.Name,
			Capabilities: pData.Capabilities,
			ActionSchemas: pData.ActionSchemas,
			Operations: pData.Operations,
			MaxConcurrent: pData.MaxConcurrent,
			Tags: pData.Tags,
			Contexts: pData.Contexts,
			BindAddresses: pData.BindAddresses,
			HostID: pData.HostID,
			SharedMounts: pData.SharedMounts
		}, pWebSocket._UpgradeSessionID || null);

		// Diagnostic: confirm what was actually STORED on the beacon record.
		if (tmpNoisy >= 2)
		{
			this.log.info(`[WSRegister] stored beacon ${tmpBeacon.BeaconID}: HostID=${tmpBeacon.HostID || '(null)'} SharedMounts=${JSON.stringify(tmpBeacon.SharedMounts || [])}`);
		}

		pWebSocket._BeaconID = tmpBeacon.BeaconID;
		this._BeaconWebSockets[tmpBeacon.BeaconID] = pWebSocket;

		this.log.info(`Ultravisor WebSocket: beacon [${tmpBeacon.BeaconID}] "${pData.Name}" registered via WebSocket.`);

		// Tell the Observer about the registration + WS open so it can
		// classify Liveness without waiting for its periodic tick. Phase 3.
		let tmpObs = this._getService('UltravisorObserver');
		if (tmpObs)
		{
			try { tmpObs.onBeaconRegistered(tmpBeacon); }
			catch (pErr) { /* best effort */ }
			try { tmpObs.onBeaconWSOpen(tmpBeacon.BeaconID, tmpBeacon); }
			catch (pErr) { /* best effort */ }
		}

		// Send registration confirmation back
		if (pWebSocket.readyState === libWebSocket.OPEN)
		{
			pWebSocket.send(JSON.stringify({
				EventType: 'BeaconRegistered',
				BeaconID: tmpBeacon.BeaconID
			}));
		}
	}

	/**
	 * Decide whether a beacon may join the mesh. Three modes, in order:
	 *
	 *   1. Promiscuous (default) — always admit. Same behavior the hub
	 *      had before the auth beacon work; nothing on the wire changes
	 *      and existing deployments need no config update.
	 *
	 *   2. Non-promiscuous + this is the auth beacon's own join — accept
	 *      iff the JoinSecret matches `UltravisorBootstrapAuthSecret`
	 *      from config. We cannot consult the auth beacon to validate
	 *      itself (chicken-and-egg), so the bootstrap secret is the one
	 *      "trust me, I'm authorized" credential the hub keeps locally.
	 *      A beacon counts as "the auth beacon" when it advertises the
	 *      Authentication capability AND no other auth beacon is
	 *      currently registered. With UltravisorAuthBeaconRejoinViaBootstrap
	 *      set to true, it also counts when it is reclaiming its own record
	 *      after its connection dropped (see _isRejoinableAuthRecord).
	 *
	 *   3. Non-promiscuous + any other beacon — dispatch
	 *      AUTH_ValidateBeaconJoin to the live auth beacon via the
	 *      bridge. If the bridge isn't available (no auth beacon
	 *      connected yet) we fail closed: better to reject a real beacon
	 *      than to admit an attacker during a bootstrap window.
	 *
	 * The callback is invoked exactly once: (pError, pAdmitted, pReason).
	 */
	_admitBeaconForRegistration(pData, fCallback, pSession)
	{
		// Config keys live in fable.ProgramConfiguration (gathered from
		// .ultravisor.json + DefaultProgramConfiguration). fable.settings
		// is a separate, mostly-empty bag that some legacy code reads —
		// don't be fooled by either pattern in nearby files.
		let tmpConfig = (this.fable && this.fable.ProgramConfiguration) || {};
		let tmpNonPromiscuous = !!tmpConfig.UltravisorNonPromiscuous;
		if (this.fable && this.fable.LogNoisiness >= 1)
		{
			this.log.info(`[Admission] beacon "${pData.Name}" caps=[${(pData.Capabilities||[]).join(',')}] joinSecret=${pData.JoinSecret ? '(present)' : '(none)'} nonPromiscuous=${tmpNonPromiscuous}`);
		}
		if (!tmpNonPromiscuous)
		{
			return fCallback(null, true);
		}

		let tmpCaps = Array.isArray(pData.Capabilities) ? pData.Capabilities : [];
		let tmpClaimsAuth = tmpCaps.indexOf('Authentication') >= 0;
		let tmpJoinSecret = pData.JoinSecret || '';

		// Bootstrap path: this beacon claims Authentication AND no auth
		// beacon is registered yet. Compare against the local
		// UltravisorBootstrapAuthSecret using a constant-time compare
		// so timing differences can't leak the secret.
		let tmpBridge = this._getService('UltravisorAuthBeaconBridge');
		let tmpAuthAlreadyConnected = tmpBridge && tmpBridge.isAvailable();

		// Opt-in rejoin. A dropped auth beacon's record stays registered, so
		// isAvailable() stays true and the auth beacon's own reconnect would
		// be sent to itself to validate, which nothing answers. With
		// UltravisorAuthBeaconRejoinViaBootstrap === true, that reconnect may
		// present the bootstrap secret instead. Unset, this is always false
		// and the routing below is unchanged.
		let tmpAuthRejoin = !!(tmpClaimsAuth
			&& tmpAuthAlreadyConnected
			&& (tmpConfig.UltravisorAuthBeaconRejoinViaBootstrap === true)
			&& this._isRejoinableAuthRecord(pData.Name));
		if (tmpAuthRejoin)
		{
			this.log.info(`[Admission] auth beacon "${pData.Name}" is reclaiming its dropped record; checking the bootstrap secret.`);
		}
		if (tmpClaimsAuth && (!tmpAuthAlreadyConnected || tmpAuthRejoin))
		{
			let tmpExpected = tmpConfig.UltravisorBootstrapAuthSecret || '';
			if (!tmpExpected)
			{
				return fCallback(null, false,
					'Non-promiscuous mode requires UltravisorBootstrapAuthSecret in config');
			}
			if (!this._constantTimeEqual(tmpJoinSecret, tmpExpected))
			{
				return fCallback(null, false, 'Bootstrap auth secret mismatch');
			}
			return fCallback(null, true);
		}

		// Standard path: ask the auth beacon to validate this join.
		if (!tmpBridge || !tmpAuthAlreadyConnected)
		{
			return fCallback(null, false,
				'No auth beacon connected; cannot validate beacon join in non-promiscuous mode');
		}

		// UltravisorBeaconJoinViaSession: a beacon that logged in is judged
		// on the user behind its session, and any join secret it sent is not
		// used. Without a session it falls back to the join secret. Unset,
		// the join secret is the only credential, as before.
		let tmpSessionUser = null;
		if (tmpConfig.UltravisorBeaconJoinViaSession === true)
		{
			tmpSessionUser = this._beaconJoinSessionUser(pSession);
			if (!tmpSessionUser && !tmpJoinSecret)
			{
				return fCallback(null, false,
					'Beacon join needs a logged-in session or a join secret; the beacon presented neither (did its login fail?)');
			}
			if (tmpSessionUser)
			{
				tmpJoinSecret = '';
			}
		}
		tmpBridge.validateBeaconJoin(pData.Name || '', tmpJoinSecret, tmpCaps, tmpSessionUser).then((pResult) =>
		{
			if (pResult && pResult.Available && pResult.Allowed)
			{
				return fCallback(null, true);
			}
			let tmpReason = (pResult && (pResult.Reason || pResult.Error))
				|| 'Auth beacon denied beacon join';
			return fCallback(null, false, tmpReason);
		}).catch((pErr) => fCallback(pErr));
	}

	/**
	 * Send an explicit rejection frame and close the socket so the
	 * client knows it was denied (vs. a generic disconnect that looks
	 * like a transient network blip and triggers exponential reconnect).
	 */
	_rejectBeaconJoin(pWebSocket, pReason)
	{
		if (pWebSocket && pWebSocket.readyState === libWebSocket.OPEN)
		{
			try
			{
				pWebSocket.send(JSON.stringify({
					EventType: 'BeaconRejected',
					Reason: pReason || 'Beacon admission denied'
				}));
			}
			catch (pErr) { /* socket dying — close handler will clean up */ }
			try { pWebSocket.close(4403, 'Beacon admission denied'); }
			catch (pErr) { /* ignore */ }
		}
	}

	/**
	 * The user a beacon join is judged on under UltravisorBeaconJoinViaSession:
	 * the identity fields of the session's user record, never the session ID.
	 *
	 * @param {object} [pSession] - an orator-authentication session
	 * @returns {{ LoginID: string, IDUser: number, Roles: Array<string> }|null}
	 *   null when there is no logged-in user
	 */
	_beaconJoinSessionUser(pSession)
	{
		let tmpRecord = pSession && pSession.UserRecord;
		if (!tmpRecord || pSession.Anonymous || !pSession.SessionID || pSession.SessionID === 'anonymous')
		{
			return null;
		}
		return {
			LoginID: String(tmpRecord.LoginID || ''),
			IDUser: tmpRecord.IDUser || 0,
			Roles: Array.isArray(tmpRecord.Roles) ? tmpRecord.Roles.slice() : []
		};
	}

	/**
	 * Constant-time string compare via crypto.timingSafeEqual on
	 * Buffers of equal length. Pads/diffs unequal-length inputs as
	 * "not equal" without revealing length difference timing.
	 */
	_constantTimeEqual(pA, pB)
	{
		let tmpA = Buffer.from(String(pA || ''), 'utf8');
		let tmpB = Buffer.from(String(pB || ''), 'utf8');
		if (tmpA.length !== tmpB.length) return false;
		try { return libCrypto.timingSafeEqual(tmpA, tmpB); }
		catch (pErr) { return false; }
	}

	/**
	 * Whether an Authentication beacon joining under pName is the auth
	 * beacon coming back for its own record after its WebSocket dropped.
	 * Only _admitBeaconForRegistration calls this, and only when
	 * UltravisorAuthBeaconRejoinViaBootstrap is true. All four must hold:
	 *
	 *   1. A record with this Name advertises Authentication. A new name
	 *      never gets the bootstrap path while an auth record exists.
	 *   2. That record has no socket entry at all. The entry is removed
	 *      only after the old socket's close is processed, so a CLOSING
	 *      socket still counts. Admitting before then would let the late
	 *      close handler delete the new socket's entry.
	 *   3. It was dropped (DisconnectedAt is set) and has not been
	 *      reclaimed or heartbeated since. This keeps out an auth beacon on
	 *      HTTP transport, which has no socket entry but keeps heartbeating.
	 *      Status is not used: finishing a work item can flip a dropped
	 *      record back to Online with no socket behind it.
	 *   4. No other Authentication record has an OPEN socket. While a live
	 *      auth beacon exists, it validates the join as it always has.
	 *
	 * Anything missing or unexpected returns false, which leaves the join
	 * on the validate path.
	 *
	 * @param {string} pName - Name from the BeaconRegister frame
	 * @returns {boolean}
	 */
	_isRejoinableAuthRecord(pName)
	{
		try
		{
			let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
			if (!pName || !tmpCoordinator)
			{
				return false;
			}

			let tmpRecord = tmpCoordinator.findBeaconByName(pName);
			if (!tmpRecord
				|| !Array.isArray(tmpRecord.Capabilities)
				|| tmpRecord.Capabilities.indexOf('Authentication') < 0)
			{
				return false;
			}

			if (this._BeaconWebSockets[tmpRecord.BeaconID])
			{
				return false;
			}

			// A missing or unparseable timestamp parses to NaN, which fails.
			if (!tmpRecord.DisconnectedAt
				|| !(Date.parse(tmpRecord.LastHeartbeat) <= Date.parse(tmpRecord.DisconnectedAt)))
			{
				return false;
			}

			let tmpBeacons = tmpCoordinator.listBeacons() || [];
			for (let i = 0; i < tmpBeacons.length; i++)
			{
				let tmpOther = tmpBeacons[i];
				if (!tmpOther || tmpOther.BeaconID === tmpRecord.BeaconID)
				{
					continue;
				}
				if ((tmpOther.Capabilities || []).indexOf('Authentication') < 0)
				{
					continue;
				}
				let tmpSocket = this._BeaconWebSockets[tmpOther.BeaconID];
				if (tmpSocket && tmpSocket.readyState === libWebSocket.OPEN)
				{
					return false;
				}
			}

			return true;
		}
		catch (pError)
		{
			this.log.warn(`[Admission] rejoin check for "${pName}" failed, using the validate path: ${pError.message}`);
			return false;
		}
	}

	/**
	 * UltravisorBeaconWSFrameIdentity, read per frame: which beacon a
	 * WebSocket BeaconHeartbeat or Deregister frame acts on.
	 *
	 *   unset (default) - the BeaconID in the frame, exactly as before.
	 *   'warn'          - the BeaconID in the frame, with a warning (once per
	 *                     socket and frame type) when it is not the beacon
	 *                     this socket registered.
	 *   true / 'socket' - the beacon this socket registered, and only while
	 *                     this socket is still the one mapped to it. The
	 *                     frame's BeaconID is ignored.
	 *
	 * Any other value is treated as unset. Never derived from
	 * UltravisorNonPromiscuous: on a promiscuous hub any socket can register
	 * under another beacon's Name, so socket mode protects nothing there.
	 *
	 * @returns {string} 'socket', 'warn' or '' (off)
	 */
	_wsFrameIdentityMode()
	{
		let tmpConfig = (this.fable && this.fable.ProgramConfiguration) || {};
		let tmpMode = tmpConfig.UltravisorBeaconWSFrameIdentity;
		if (tmpMode === true || tmpMode === 'socket')
		{
			return 'socket';
		}
		return (tmpMode === 'warn') ? 'warn' : '';
	}

	/**
	 * The BeaconID a BeaconHeartbeat or Deregister frame acts on, per
	 * _wsFrameIdentityMode. Null means do nothing.
	 *
	 * @param {object} pWebSocket - the socket the frame arrived on
	 * @param {object} pData - the frame
	 * @param {string} pAction - 'BeaconHeartbeat' or 'Deregister'
	 * @returns {string|null|undefined}
	 */
	_resolveWSFrameBeaconID(pWebSocket, pData, pAction)
	{
		let tmpMode = this._wsFrameIdentityMode();
		if (tmpMode === '')
		{
			return pData.BeaconID;
		}

		let tmpBound = (pWebSocket && pWebSocket._BeaconID) || null;
		let tmpNamed = pData.BeaconID || null;
		if (tmpMode === 'warn')
		{
			if (tmpNamed !== tmpBound)
			{
				this._warnFrameIdentityOnce(pWebSocket, pAction,
					`${pAction} named [${tmpNamed}] on the socket of [${tmpBound || 'no registered beacon'}]; acting on [${tmpNamed}] (UltravisorBeaconWSFrameIdentity=warn).`);
			}
			return pData.BeaconID;
		}

		// Socket mode. A socket that a newer registration under the same Name
		// has displaced still carries the old _BeaconID, so ownership is
		// checked against the map, not only the socket.
		if (!tmpBound || this._BeaconWebSockets[tmpBound] !== pWebSocket)
		{
			if (pAction === 'Deregister' && pWebSocket)
			{
				// Remembered so a registration still in admission on this
				// socket is not bound after the beacon asked to stop.
				pWebSocket._DeregisterRequested = true;
			}
			this._warnFrameIdentityOnce(pWebSocket, pAction,
				`dropped ${pAction} naming [${tmpNamed}]: this socket holds no current registration.`);
			return null;
		}
		if (tmpNamed && tmpNamed !== tmpBound)
		{
			this._warnFrameIdentityOnce(pWebSocket, pAction,
				`${pAction} named [${tmpNamed}] on the socket of [${tmpBound}]; acting on [${tmpBound}].`);
		}
		return tmpBound;
	}

	/**
	 * Heartbeats arrive every few seconds per beacon, so a frame-identity
	 * warning is logged once per socket and frame type.
	 */
	_warnFrameIdentityOnce(pWebSocket, pAction, pMessage)
	{
		if (pWebSocket)
		{
			pWebSocket._FrameIdentityWarned = pWebSocket._FrameIdentityWarned || {};
			if (pWebSocket._FrameIdentityWarned[pAction])
			{
				return;
			}
			pWebSocket._FrameIdentityWarned[pAction] = true;
		}
		this.log.warn(`Ultravisor WebSocket: ${pMessage}`);
	}

	/**
	 * Socket mode only, from _completeBeaconWSRegister: admission finished
	 * on a socket that has closed, or on which the beacon asked to stop. A
	 * beacon that asked to stop is deregistered, which releases its work,
	 * unless another live socket now holds its record. A socket that only
	 * closed leaves the record as the drop left it, holding its work for
	 * the reconnect.
	 */
	_abandonLateWSRegister(pWebSocket, pData, pCoordinator)
	{
		let tmpExisting = pCoordinator.findBeaconByName(pData.Name);
		if (pWebSocket._DeregisterRequested && tmpExisting && !this._BeaconWebSockets[tmpExisting.BeaconID])
		{
			pCoordinator.deregisterBeacon(tmpExisting.BeaconID);
			this.log.info(`Ultravisor WebSocket: beacon [${tmpExisting.BeaconID}] "${pData.Name}" asked to stop before its registration completed; deregistered.`);
			let tmpObs = this._getService('UltravisorObserver');
			if (tmpObs)
			{
				try { tmpObs.onBeaconDeregistered(tmpExisting.BeaconID); }
				catch (pErr) { /* best effort */ }
			}
			return;
		}
		this.log.info(`Ultravisor WebSocket: beacon "${pData.Name}" finished admission on a socket that is closed or stopping; not binding it.`);
	}

	/**
	 * UltravisorBeaconWSWorkFrameIdentity, read per frame: which socket may
	 * report the result of a work item (WorkComplete, WorkError, WorkProgress,
	 * WorkCancelAck, WorkCanceled, WorkResultUpload).
	 *
	 *   unset (default) - act on every such frame, exactly as before.
	 *   'warn'          - act on every frame, with a warning (once per socket
	 *                     and frame type) when the socket is not the item's
	 *                     assigned beacon.
	 *   true / 'socket' - act only on a frame from the socket that holds the
	 *                     item's assigned registration.
	 *
	 * Any other value is treated as unset. Never derived from
	 * UltravisorNonPromiscuous or _isSecuredMode.
	 *
	 * @returns {string} 'socket', 'warn' or '' (off)
	 */
	_wsWorkFrameIdentityMode()
	{
		let tmpConfig = (this.fable && this.fable.ProgramConfiguration) || {};
		let tmpMode = tmpConfig.UltravisorBeaconWSWorkFrameIdentity;
		if (tmpMode === true || tmpMode === 'socket')
		{
			return 'socket';
		}
		return (tmpMode === 'warn') ? 'warn' : '';
	}

	/**
	 * Whether the hub should act on a work-result frame that arrived on
	 * pWebSocket for pWorkItemHash, per _wsWorkFrameIdentityMode. Without the
	 * key this is always true, so the handlers keep their old behaviour. In
	 * socket mode it is true only when the socket still holds a current
	 * registration and that beacon is the item's AssignedBeaconID. A frame
	 * from any other socket, or for an item with no assigned beacon, is
	 * dropped, which is what stops an unregistered socket forging the result
	 * of a dispatch (an AUTH_Login or AUTH_ValidateBeaconJoin among them).
	 *
	 * @param {object} pWebSocket - the socket the frame arrived on
	 * @param {string} pWorkItemHash - the item the frame names
	 * @param {string} pAction - the frame name, for the log line
	 * @returns {boolean} true to act on the frame, false to drop it
	 */
	_wsWorkFrameAuthorized(pWebSocket, pWorkItemHash, pAction)
	{
		let tmpMode = this._wsWorkFrameIdentityMode();
		if (tmpMode === '')
		{
			return true;
		}

		let tmpBound = (pWebSocket && pWebSocket._BeaconID) || null;
		let tmpOwns = false;
		if (tmpBound && this._BeaconWebSockets[tmpBound] === pWebSocket)
		{
			let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
			let tmpItem = (tmpCoordinator && pWorkItemHash) ? tmpCoordinator.getWorkItem(pWorkItemHash) : null;
			tmpOwns = !!(tmpItem && tmpItem.AssignedBeaconID && tmpItem.AssignedBeaconID === tmpBound);
		}
		if (tmpOwns)
		{
			return true;
		}
		if (tmpMode === 'warn')
		{
			this._warnFrameIdentityOnce(pWebSocket, 'work:' + pAction,
				`${pAction} for [${pWorkItemHash}] on the socket of [${tmpBound || 'no registered beacon'}], which is not the item's assigned beacon; honoring it (UltravisorBeaconWSWorkFrameIdentity=warn).`);
			return true;
		}
		this._warnFrameIdentityOnce(pWebSocket, 'work:' + pAction,
			`dropped ${pAction} for [${pWorkItemHash}] from the socket of [${tmpBound || 'no registered beacon'}]: not the item's assigned beacon.`);
		return false;
	}

	/**
	 * Handle a beacon heartbeat over WebSocket.
	 */
	_handleBeaconWSHeartbeat(pData, pWebSocket)
	{
		let tmpBeaconID = this._resolveWSFrameBeaconID(pWebSocket, pData, 'BeaconHeartbeat');
		let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
		if (tmpCoordinator && tmpBeaconID)
		{
			tmpCoordinator.heartbeat(tmpBeaconID);
		}
		let tmpObs = this._getService('UltravisorObserver');
		if (tmpObs && tmpBeaconID)
		{
			try { tmpObs.onBeaconHeartbeat(tmpBeaconID); }
			catch (pErr) { /* best effort */ }
		}
	}

	/**
	 * Handle work item completion reported over WebSocket.
	 */
	_handleBeaconWSWorkComplete(pData, pWebSocket)
	{
		let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
		if (!tmpCoordinator || !pData.WorkItemHash)
		{
			return;
		}
		if (!this._wsWorkFrameAuthorized(pWebSocket, pData.WorkItemHash, 'WorkComplete'))
		{
			return;
		}

		// Take the reporting beacon from the connection rather than the
		// frame.  The socket's identity was established at registration;
		// a self-reported BeaconID in the payload is just a claim.
		let tmpReportingBeaconID = (pWebSocket && pWebSocket._BeaconID)
			? pWebSocket._BeaconID
			: (pData.BeaconID || null);

		tmpCoordinator.completeWorkItem(pData.WorkItemHash,
			{
				Outputs: pData.Outputs || {},
				Log: pData.Log || [],
				ReportingBeaconID: tmpReportingBeaconID,
				AttemptNumber: pData.AttemptNumber || null
			},
			function (pError)
			{
				if (pError)
				{
					this.log.warn(`Ultravisor WebSocket: error completing work item [${pData.WorkItemHash}]: ${pError.message}`);
				}
			}.bind(this));
	}

	/**
	 * Handle work item error reported over WebSocket.
	 */
	_handleBeaconWSWorkError(pData, pWebSocket)
	{
		let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
		if (!tmpCoordinator || !pData.WorkItemHash)
		{
			return;
		}
		if (!this._wsWorkFrameAuthorized(pWebSocket, pData.WorkItemHash, 'WorkError'))
		{
			return;
		}

		tmpCoordinator.failWorkItem(pData.WorkItemHash,
			{ ErrorMessage: pData.ErrorMessage || 'Unknown error', Log: pData.Log || [] },
			function (pError)
			{
				if (pError)
				{
					this.log.warn(`Ultravisor WebSocket: error failing work item [${pData.WorkItemHash}]: ${pError.message}`);
				}
			}.bind(this));
	}

	/**
	 * Handle work progress reported over WebSocket.
	 */
	_handleBeaconWSWorkProgress(pData, pWebSocket)
	{
		let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
		if (!tmpCoordinator || !pData.WorkItemHash)
		{
			return;
		}
		if (!this._wsWorkFrameAuthorized(pWebSocket, pData.WorkItemHash, 'WorkProgress'))
		{
			return;
		}

		tmpCoordinator.updateProgress(pData.WorkItemHash, pData.ProgressData || {});
	}

	/**
	 * Handle beacon deregistration over WebSocket.
	 */
	_handleBeaconWSDeregister(pWebSocket, pData)
	{
		let tmpBeaconID = this._resolveWSFrameBeaconID(pWebSocket, pData, 'Deregister');
		let tmpObs = this._getService('UltravisorObserver');
		if (tmpObs && tmpBeaconID)
		{
			try { tmpObs.onBeaconWSClose(tmpBeaconID); }
			catch (pErr) { /* best effort */ }
		}

		let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
		if (tmpCoordinator && tmpBeaconID)
		{
			tmpCoordinator.deregisterBeacon(tmpBeaconID);
			this.log.info(`Ultravisor WebSocket: beacon [${tmpBeaconID}] deregistered.`);
		}

		if (tmpObs && tmpBeaconID)
		{
			try { tmpObs.onBeaconDeregistered(tmpBeaconID); }
			catch (pErr) { /* best effort */ }
		}

		delete this._BeaconWebSockets[tmpBeaconID];
		pWebSocket._BeaconID = null;

		if (pWebSocket.readyState === libWebSocket.OPEN)
		{
			pWebSocket.send(JSON.stringify({ EventType: 'Deregistered' }));
		}
	}

	/**
	 * Clean up beacon WebSocket state when a connection closes.
	 */
	_cleanupBeaconWS(pWebSocket)
	{
		let tmpBeaconID = pWebSocket._BeaconID;
		if (!tmpBeaconID)
		{
			return;
		}

		delete this._BeaconWebSockets[tmpBeaconID];
		pWebSocket._BeaconID = null;

		// Phase 3: tell the Observer about the WS close BEFORE the
		// Coordinator deregister blows away the beacon record. The
		// Observer needs the record to update Liveness=Dead and to
		// re-classify any in-flight work items pinned to this beacon
		// in the same tick (~5s) instead of the 120s heartbeat window.
		let tmpObs = this._getService('UltravisorObserver');
		if (tmpObs)
		{
			try { tmpObs.onBeaconWSClose(tmpBeaconID); }
			catch (pErr) { /* best effort */ }
		}

		// Deregister the beacon from the coordinator.  ConnectionLost
		// distinguishes this from the explicit Deregister frame: the
		// socket dropped, which says nothing about whether the beacon
		// stopped working.  It keeps its in-flight work (see
		// Coordinator.deregisterBeacon) so a second beacon cannot pick
		// up a job the first one is still running.
		let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
		if (tmpCoordinator)
		{
			tmpCoordinator.deregisterBeacon(tmpBeaconID, { ConnectionLost: true });
			this.log.info(`Ultravisor WebSocket: beacon [${tmpBeaconID}] disconnected.`);
		}

		if (tmpObs)
		{
			try { tmpObs.onBeaconDeregistered(tmpBeaconID); }
			catch (pErr) { /* best effort */ }
		}
	}

	/**
	 * Push a work item to a beacon connected via WebSocket.
	 *
	 * @param {string} pBeaconID - The target beacon ID.
	 * @param {object} pWorkItem - The work item to push.
	 * @returns {boolean} True if the work item was sent.
	 */
	pushWorkItemToBeacon(pBeaconID, pWorkItem)
	{
		let tmpWS = this._BeaconWebSockets[pBeaconID];
		if (!tmpWS || tmpWS.readyState !== libWebSocket.OPEN)
		{
			return false;
		}

		tmpWS.send(JSON.stringify({
			EventType: 'WorkItem',
			WorkItem: pWorkItem
		}));

		return true;
	}

	/**
	 * Push a cancel request to the beacon running a work item.
	 *
	 * Same channel and same shape as pushWorkItemToBeacon -- the beacon
	 * is already listening on it, so cancellation needs no second
	 * transport and no polling route.  This asks the beacon to stop; it
	 * does not stop it.  The beacon finishes whatever step it is in and
	 * reports the outcome, which is the only safe contract when the work
	 * on the other end may be an agent session partway through a commit.
	 *
	 * @param {string} pBeaconID - The target beacon ID.
	 * @param {string} pWorkItemHash - The work item to cancel.
	 * @param {string} pReason - Operator-supplied reason.
	 * @returns {boolean} True if the cancel request was sent.
	 */
	pushCancelToBeacon(pBeaconID, pWorkItemHash, pReason)
	{
		let tmpWS = this._BeaconWebSockets[pBeaconID];
		if (!tmpWS || tmpWS.readyState !== libWebSocket.OPEN)
		{
			return false;
		}

		tmpWS.send(JSON.stringify({
			EventType: 'Cancel',
			WorkItemHash: pWorkItemHash,
			Reason: pReason || ''
		}));

		return true;
	}

	/**
	 * Handle a beacon acknowledging a cancel request over WebSocket.
	 */
	_handleBeaconWSWorkCancelAck(pData, pWebSocket)
	{
		let tmpCoordinator = this._getService('UltravisorBeaconCoordinator');
		if (!tmpCoordinator || !pData.WorkItemHash)
		{
			return;
		}
		if (!this._wsWorkFrameAuthorized(pWebSocket, pData.WorkItemHash, 'WorkCancelAck'))
		{
			return;
		}

		tmpCoordinator.acknowledgeCancel(pData.WorkItemHash, pData.BeaconID);
	}

	/**
	 * Handle a beacon reporting that it stopped a work item cooperatively.
	 */
	_handleBeaconWSWorkCanceled(pData, pWebSocket)
	{
		let tmpScheduler = this._getService('UltravisorBeaconScheduler');
		if (!tmpScheduler || !pData.WorkItemHash)
		{
			return;
		}
		if (!this._wsWorkFrameAuthorized(pWebSocket, pData.WorkItemHash, 'WorkCanceled'))
		{
			return;
		}

		let tmpResult = tmpScheduler.confirmCancel(pData.WorkItemHash, pData.Reason || '');

		if (tmpResult && tmpResult.Error)
		{
			this.log.warn(`Ultravisor WebSocket: could not finalize canceled work item [${pData.WorkItemHash}]: ${tmpResult.Error}`);
		}
	}
}

module.exports = UltravisorAPIServer;
