/**
 * Beacon admission on the beacon's own session (UltravisorBeaconJoinViaSession)
 *
 * A beacon logs in before it connects, so the hub knows who it is. With the
 * key on, a non-promiscuous hub judges a logged-in beacon on its session's
 * user instead of on a JoinSecret.
 *
 * These tests pin:
 *   - Unset: admission is exactly as before. A session is never sent to the
 *     auth beacon, and the JoinSecret is the only credential.
 *   - On: a logged-in beacon is sent with SessionUser (LoginID, IDUser, Roles)
 *     and an empty JoinSecret, whatever secret it also sent; the session ID is
 *     never sent. A beacon without a session falls back to its JoinSecret. A
 *     beacon with neither is refused by the hub without asking the auth beacon.
 *   - An anonymous session counts as no session.
 *   - The auth beacon's own bootstrap join is unchanged.
 *   - HTTP /Beacon/Register hands the request's session to admission too.
 *
 * The coordinator, the bridge, and the WebSocket and HTTP register handlers
 * are real. Only the bridge's dispatch to the auth beacon is replaced, by a
 * recorder each test sets the answer of.
 */

const libPict = require('pict');
const libFS = require('fs');
const libPath = require('path');

const Chai = require('chai');
const Expect = Chai.expect;

const libAPIServer = require('../source/web_server/Ultravisor-API-Server.cjs');
const libAuthBeaconBridge = require('../source/services/Ultravisor-AuthBeaconBridge.cjs');
const libUltravisorBeaconCoordinator = require('../source/services/Ultravisor-Beacon-Coordinator.cjs');
const libUltravisorBeaconQueueStore = require('../source/services/persistence/Ultravisor-Beacon-QueueStore.cjs');

const TEST_BASE = libPath.resolve(__dirname, '..', '.test_staging_beacon_join_via_session');

const BOOTSTRAP_SECRET = 'bootstrap-s3cret';
const SESSION_ON = { UltravisorBeaconJoinViaSession: true };
const LIBRARIAN_SESSION =
{
	SessionID: 'session-librarian-7f3a',
	UserRecord: { LoginID: 'librarian', IDUser: 42, Roles: [ 'Curator' ], NameFirst: 'Ada', Email: 'ada@example.com' }
};
const WS_OPEN = 1;

function bindApiServerMethods(pSelf)
{
	let tmpProto = libAPIServer.prototype;
	Object.getOwnPropertyNames(tmpProto).forEach((pName) =>
	{
		let tmpDescriptor = Object.getOwnPropertyDescriptor(tmpProto, pName);
		if (pName !== 'constructor' && tmpDescriptor && typeof tmpDescriptor.value === 'function')
		{
			pSelf[pName] = tmpDescriptor.value.bind(pSelf);
		}
	});
	return pSelf;
}

let _HarnessCount = 0;

function ensureClean(pDir)
{
	if (libFS.existsSync(pDir))
	{
		libFS.rmSync(pDir, { recursive: true, force: true });
	}
	libFS.mkdirSync(pDir, { recursive: true });
}

function pause(pMs)
{
	return new Promise((fResolve) => setTimeout(fResolve, pMs));
}

/**
 * A secured hub with a registered auth beacon. The dispatch to the auth beacon
 * records its settings and answers with pHarness.allowed.
 *
 * @param {object} [pConfig] - merged over the hub's ProgramConfiguration
 * @param {object} [pOptions] - NoAuthBeacon: start with no auth beacon registered
 */
function buildHarness(pConfig, pOptions)
{
	const tmpPath = libPath.join(TEST_BASE, 'hub-' + (_HarnessCount++));
	ensureClean(tmpPath);

	let tmpFable = new libPict({ Product: 'Ultravisor-BeaconJoinViaSession-Test', LogStreams: [{ level: 'fatal' }], UltravisorFileStorePath: tmpPath, UltravisorHubInstanceID: 'testhub' });
	tmpFable.addAndInstantiateServiceTypeIfNotExists('UltravisorBeaconQueueStore', libUltravisorBeaconQueueStore);
	tmpFable.addAndInstantiateServiceTypeIfNotExists('UltravisorBeaconCoordinator', libUltravisorBeaconCoordinator);
	tmpFable.addAndInstantiateServiceTypeIfNotExists('UltravisorAuthBeaconBridge', libAuthBeaconBridge);
	Object.values(tmpFable.servicesMap.UltravisorBeaconQueueStore)[0].initialize(tmpPath);

	let tmpHarness =
	{
		coordinator: Object.values(tmpFable.servicesMap.UltravisorBeaconCoordinator)[0],
		bridge: Object.values(tmpFable.servicesMap.UltravisorAuthBeaconBridge)[0],
		allowed: true,
		dispatches: [],
		httpSession: null
	};

	if (!(pOptions && pOptions.NoAuthBeacon))
	{
		tmpHarness.coordinator.registerBeacon({ Name: 'auth-beacon', Capabilities: [ 'Authentication' ], MaxConcurrent: 4 }, 'session-auth');
	}

	tmpHarness.bridge._dispatchAuthAction = function (pAction, pSettings)
	{
		tmpHarness.dispatches.push({ Action: pAction, Settings: JSON.parse(JSON.stringify(pSettings)) });
		return Promise.resolve({ Available: true, Allowed: tmpHarness.allowed, Reason: tmpHarness.allowed ? '' : 'refused by the test recorder' });
	};

	let tmpSelf =
	{
		fable:
		{
			ProgramConfiguration: Object.assign({ UltravisorNonPromiscuous: true, UltravisorBootstrapAuthSecret: BOOTSTRAP_SECRET }, pConfig || {}),
			servicesMap: tmpFable.servicesMap,
			LogNoisiness: 0
		},
		log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {} },
		_BeaconWebSockets: {},
		_OratorAuth: { getSessionForRequest: () => tmpHarness.httpSession }
	};
	bindApiServerMethods(tmpSelf);
	tmpHarness.self = tmpSelf;
	return tmpHarness;
}

function fakeSocket(pUpgradeSession)
{
	return {
		readyState: WS_OPEN,
		_UpgradeSession: pUpgradeSession || null,
		Frames: [],
		send: function (pText)
		{
			this.Frames.push(JSON.parse(pText));
		},
		close: function ()
		{
			this.readyState = 2;
		}
	};
}

/**
 * A BeaconRegister frame through the real WebSocket register handler.
 *
 * @param {object} pHarness
 * @param {object} pOptions - Name, JoinSecret, Capabilities, Session (the upgrade session)
 */
async function join(pHarness, pOptions)
{
	let tmpSocket = fakeSocket(pOptions.Session);
	let tmpFrame = { Name: pOptions.Name || 'catalog-worker', Capabilities: pOptions.Capabilities || [ 'Shelving' ], MaxConcurrent: 1 };
	if (pOptions.JoinSecret !== undefined)
	{
		tmpFrame.JoinSecret = pOptions.JoinSecret;
	}
	pHarness.self._handleBeaconWSRegister(tmpSocket, tmpFrame);
	await new Promise((fResolve) => setImmediate(fResolve));
	let tmpRejected = tmpSocket.Frames.find((pFrame) => pFrame.EventType === 'BeaconRejected');
	return {
		Admitted: !!tmpSocket.Frames.find((pFrame) => pFrame.EventType === 'BeaconRegistered'),
		Reason: tmpRejected ? tmpRejected.Reason : null
	};
}

function joinChecks(pHarness)
{
	return pHarness.dispatches.filter((pDispatch) => pDispatch.Action === 'AUTH_ValidateBeaconJoin').map((pDispatch) => pDispatch.Settings);
}

suite
(
	'Ultravisor beacon join on the beacon\'s session',
	function ()
	{
		suiteTeardown(function ()
		{
			if (libFS.existsSync(TEST_BASE))
			{
				libFS.rmSync(TEST_BASE, { recursive: true, force: true });
			}
		});

		suite('key unset', function ()
		{
			test('a logged-in beacon is checked on its JoinSecret only, as before', async function ()
			{
				let tmpHarness = buildHarness();
				let tmpResult = await join(tmpHarness, { JoinSecret: 'shelf-key', Session: LIBRARIAN_SESSION });
				Expect(tmpResult.Admitted).to.equal(true);
				Expect(joinChecks(tmpHarness)).to.deep.equal([ { BeaconName: 'catalog-worker', JoinSecret: 'shelf-key', Capabilities: [ 'Shelving' ] } ]);
			});

			test('any value but true leaves it unset', async function ()
			{
				let tmpHarness = buildHarness({ UltravisorBeaconJoinViaSession: 'true' });
				await join(tmpHarness, { JoinSecret: 'shelf-key', Session: LIBRARIAN_SESSION });
				Expect(joinChecks(tmpHarness)[0]).to.not.have.property('SessionUser');
				Expect(joinChecks(tmpHarness)[0].JoinSecret).to.equal('shelf-key');
			});
		});

		suite('key on', function ()
		{
			test('a logged-in beacon is checked on its session user, not on a secret it also sent', async function ()
			{
				let tmpHarness = buildHarness(SESSION_ON);
				let tmpResult = await join(tmpHarness, { JoinSecret: 'shelf-key', Session: LIBRARIAN_SESSION });
				Expect(tmpResult.Admitted).to.equal(true);
				Expect(joinChecks(tmpHarness)).to.deep.equal(
					[
						{
							BeaconName: 'catalog-worker',
							JoinSecret: '',
							Capabilities: [ 'Shelving' ],
							SessionUser: { LoginID: 'librarian', IDUser: 42, Roles: [ 'Curator' ] }
						}
					]);
			});

			test('the session ID never reaches the auth beacon', async function ()
			{
				let tmpHarness = buildHarness(SESSION_ON);
				await join(tmpHarness, { Session: LIBRARIAN_SESSION });
				Expect(JSON.stringify(tmpHarness.dispatches)).to.not.contain(LIBRARIAN_SESSION.SessionID);
			});

			test('the auth beacon\'s refusal is passed back', async function ()
			{
				let tmpHarness = buildHarness(SESSION_ON);
				tmpHarness.allowed = false;
				let tmpResult = await join(tmpHarness, { Session: LIBRARIAN_SESSION });
				Expect(tmpResult.Admitted).to.equal(false);
				Expect(tmpResult.Reason).to.equal('refused by the test recorder');
			});

			test('a beacon without a session falls back to its JoinSecret', async function ()
			{
				let tmpHarness = buildHarness(SESSION_ON);
				let tmpResult = await join(tmpHarness, { JoinSecret: 'shelf-key' });
				Expect(tmpResult.Admitted).to.equal(true);
				Expect(joinChecks(tmpHarness)).to.deep.equal([ { BeaconName: 'catalog-worker', JoinSecret: 'shelf-key', Capabilities: [ 'Shelving' ] } ]);
			});

			test('a beacon with neither is refused by the hub without asking the auth beacon', async function ()
			{
				let tmpHarness = buildHarness(SESSION_ON);
				let tmpResult = await join(tmpHarness, {});
				Expect(tmpResult.Admitted).to.equal(false);
				Expect(tmpResult.Reason).to.match(/logged-in session or a join secret/);
				Expect(joinChecks(tmpHarness)).to.have.length(0);
			});

			test('an anonymous session counts as no session', async function ()
			{
				let tmpHarness = buildHarness(SESSION_ON);
				let tmpAnonymous = { SessionID: 'anonymous', UserRecord: { LoginID: 'guest', IDUser: 0 } };
				let tmpResult = await join(tmpHarness, { Session: tmpAnonymous });
				Expect(tmpResult.Admitted).to.equal(false);
				Expect(joinChecks(tmpHarness)).to.have.length(0);
				let tmpFlagged = await join(tmpHarness, { Session: { SessionID: 'session-x', Anonymous: true, UserRecord: { LoginID: 'guest' } } });
				Expect(tmpFlagged.Admitted).to.equal(false);
				Expect(joinChecks(tmpHarness)).to.have.length(0);
			});

			test('the auth beacon\'s bootstrap join is unchanged', async function ()
			{
				let tmpHarness = buildHarness(SESSION_ON, { NoAuthBeacon: true });
				let tmpWrong = await join(tmpHarness, { Name: 'auth-beacon', Capabilities: [ 'Authentication' ], JoinSecret: 'wrong', Session: LIBRARIAN_SESSION });
				Expect(tmpWrong.Admitted).to.equal(false);
				Expect(tmpWrong.Reason).to.equal('Bootstrap auth secret mismatch');
				let tmpRight = await join(tmpHarness, { Name: 'auth-beacon', Capabilities: [ 'Authentication' ], JoinSecret: BOOTSTRAP_SECRET, Session: LIBRARIAN_SESSION });
				Expect(tmpRight.Admitted).to.equal(true);
				Expect(joinChecks(tmpHarness)).to.have.length(0);
			});
		});

		suite('HTTP /Beacon/Register', function ()
		{
			test('enforce hands the request\'s session to admission', async function ()
			{
				let tmpHarness = buildHarness(Object.assign({ UltravisorHTTPBeaconAdmission: 'enforce' }, SESSION_ON));
				tmpHarness.httpSession = LIBRARIAN_SESSION;
				let tmpCode = null;
				let tmpDone = new Promise((fResolve) =>
				{
					tmpHarness.self._handleBeaconHTTPRegister(
						{ body: { Name: 'catalog-worker', Capabilities: [ 'Shelving' ], MaxConcurrent: 1 } },
						{
							headersSent: false,
							send: function (pCodeOrBody)
							{
								this.headersSent = true;
								tmpCode = (typeof pCodeOrBody === 'number') ? pCodeOrBody : 200;
							}
						},
						fResolve);
				});
				await Promise.race([ tmpDone, pause(500) ]);
				Expect(tmpCode).to.equal(200);
				Expect(joinChecks(tmpHarness)).to.have.length(1);
				Expect(joinChecks(tmpHarness)[0].SessionUser).to.deep.equal({ LoginID: 'librarian', IDUser: 42, Roles: [ 'Curator' ] });
			});
		});
	}
);
