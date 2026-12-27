// -----------------------------------------------------------------------------
// HomeKit controller: the link between Gladys and the paired accessories.
//
// For every paired accessory (one HomeKit pairing = one IP endpoint, a bridge
// exposing several accessories counts as one):
//   1. read its accessory database (`/accessories`) and map it to Gladys
//      devices (one Gladys device per HomeKit accessory, `aid`);
//   2. subscribe to the characteristic events (real-time updates);
//   3. refresh every readable characteristic every `poll_frequency` seconds
//      (safety net for lost events and characteristics without events);
//   4. on any failure, mark it offline and retry with a growing delay,
//      re-resolving its IP address through mDNS (DHCP lease change).
//
// Some accessories accept a single session: each request then kills the event
// connection. They are detected and switched to one shared connection
// (see switchToSingleConnection).
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import {
  PAIRING_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  deviceIdFromPairingData,
  hapClientFactory,
  pairMethodFor,
  withTimeout,
} from './hap/client.js';
import {
  findAccessory,
  normalizeDeviceId,
  normalizeSetupCode,
  parseHostPort,
  parseMdnsResults,
  platformIdFromDeviceId,
} from './hap/discovery.js';
import { BUTTON_PRESS, buttonFeatureValue, mapAccessory } from './mapping/index.js';
import { accessoriesWidget } from './widgets.js';

const DEVICE_TYPE = 'accessory';

// Keys declared in the manifest (`scene_triggers`, `widgets`): never rename.
export const SCENE_TRIGGERS = { BUTTON_PRESSED: 'button_pressed', STATUS: 'accessory_status' };
export const WIDGETS = { ACCESSORIES: 'accessories' };

// Delays between reconnection attempts of an unreachable accessory.
export const RETRY_DELAYS_MS = [10_000, 30_000, 60_000, 120_000, 300_000];

// Minimum delay between two automatic mDNS scans (manual scans are not
// throttled): the core allows mediated scans sparingly.
const AUTO_SCAN_INTERVAL_MS = 120_000;

// An event connection lost during a request, or this soon after one, is taken
// for an accessory accepting a single session (observed: ~230 ms).
export const SINGLE_SESSION_WINDOW_MS = 2_000;

// Characteristics read per request during a refresh.
const READ_CHUNK_SIZE = 50;

// Pairing status shown by the "Search for accessories" action, per language.
const PAIRING_STATUS = {
  gladys: {
    en: 'paired with Gladys',
    fr: 'appairé à Gladys',
    de: 'mit Gladys gekoppelt',
    es: 'emparejado con Gladys',
  },
  elsewhere: {
    en: 'paired elsewhere',
    fr: 'déjà appairé ailleurs',
    de: 'anderweitig gekoppelt',
    es: 'emparejado en otro sitio',
  },
  ready: {
    en: 'ready to pair',
    fr: 'prêt à appairer',
    de: 'bereit zum Koppeln',
    es: 'listo para emparejar',
  },
};

const charKey = (aid, iid) => `${Number(aid)}.${Number(iid)}`;

function chunk(list, size) {
  const chunks = [];
  for (let i = 0; i < list.length; i += size) {
    chunks.push(list.slice(i, i + size));
  }
  return chunks;
}

export class HomeKitController {
  /**
   * @param {object} deps
   * @param {object} deps.gladys        the SDK instance
   * @param {object} deps.store         PairingStore
   * @param {object} [deps.clientFactory] HAP client factory (tests)
   * @param {object} [deps.logger]
   * @param {Function} [deps.onDevicesChanged] called when the device list changes
   */
  constructor({ gladys, store, clientFactory = hapClientFactory, logger, onDevicesChanged }) {
    this.gladys = gladys;
    this.store = store;
    this.clientFactory = clientFactory;
    this.logger = logger ?? createLogger({ name: 'homekit' });
    this.onDevicesChanged = onDevicesChanged ?? (async () => {});
    this.config = { poll_frequency: 60, scan_timeout: 10 };
    // id -> runtime state of a paired accessory (see ensureState)
    this.states = new Map();
    // device external_id -> { id, aid }
    this.deviceIndex = new Map();
    this.refreshTimer = null;
    this.lastAutoScanAt = 0;
    this.lastConnectionStatus = null;
    this.stopped = false;
  }

  // --- Lifecycle -------------------------------------------------------------

  async start(config) {
    this.stopped = false;
    this.config = config;
    await this.store.load();
    for (const record of this.store.list()) {
      const state = this.ensureState(record.id);
      // Map the cached database right away: the devices exist (and commands
      // are routed) even while the accessory is still unreachable.
      if (record.database) {
        this.loadDatabase(state, record.database, { withValues: false });
      }
    }
    this.logger.info(`${this.states.size} paired HomeKit accessory(ies) loaded`);
    await Promise.allSettled([...this.states.keys()].map((id) => this.connect(id)));
    this.startRefreshLoop();
    await this.reportConnectionStatus();
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.refreshTimer);
    this.refreshTimer = null;
    await Promise.allSettled([...this.states.values()].map((state) => this.closeClient(state)));
    for (const state of this.states.values()) {
      clearTimeout(state.retryTimer);
    }
  }

  async updateConfig(config) {
    const pollChanged = config.poll_frequency !== this.config.poll_frequency;
    this.config = config;
    if (pollChanged && this.refreshTimer) {
      this.startRefreshLoop();
    }
  }

  startRefreshLoop() {
    clearInterval(this.refreshTimer);
    this.refreshTimer = setInterval(() => {
      this.refreshAll().catch((err) => this.logger.error('Refresh failed', err));
    }, this.config.poll_frequency * 1000);
    this.refreshTimer.unref?.();
  }

  ensureState(id) {
    const key = normalizeDeviceId(id);
    if (!this.states.has(key)) {
      this.states.set(key, {
        id: key,
        client: null,
        status: 'offline',
        failures: 0,
        lastError: null,
        retryTimer: null,
        connecting: null,
        pendingRequests: new Set(), // reads / writes in flight
        lastRequestAt: -Infinity, // end of the last read / write
        trySingleConnection: false, // next connection tests the single mode
        switching: null, // promise while switching to a single connection
        devices: new Map(), // aid -> { externalId, name, info, features }
        values: new Map(), // "aid.iid" -> last HAP value
        readable: [], // ["aid.iid"] characteristics read on refresh
        subscribable: [], // ["aid.iid"] characteristics with events
        buttons: new Map(), // "aid.iid" -> { aid, button } (scene trigger only)
        reportedOffline: false, // an "offline" scene event was fired
      });
    }
    return this.states.get(key);
  }

  // --- Connection ------------------------------------------------------------

  /**
   * Connect to a paired accessory: read its database, subscribe to events and
   * publish the current values. Never throws: failures schedule a retry.
   */
  connect(id) {
    const state = this.ensureState(id);
    if (!state.connecting) {
      state.connecting = this.doConnect(state).finally(() => {
        state.connecting = null;
      });
    }
    return state.connecting;
  }

  async doConnect(state) {
    const record = this.store.get(state.id);
    if (!record || this.stopped) {
      return;
    }
    clearTimeout(state.retryTimer);
    await this.closeClient(state);
    const trial = state.trySingleConnection;
    state.trySingleConnection = false;
    const client = this.clientFactory.create({
      id: record.id,
      host: record.host,
      port: record.port,
      pairingData: record.pairingData,
      singleConnection: trial || record.singleConnection === true,
    });
    state.client = client;
    try {
      const database = await withTimeout(
        client.getAccessories(),
        REQUEST_TIMEOUT_MS,
        `${record.name}: reading the accessory database`,
      );
      const structureChanged = this.loadDatabase(state, database, { withValues: true });
      if (structureChanged || !record.database) {
        this.store.update(record.id, { database });
        await this.store.save();
      }

      client.on('event', (event) => {
        this.handleValues(state, event?.characteristics ?? []).catch((err) =>
          this.logger.error(`${record.name}: event handling failed`, err),
        );
      });
      client.on('event-disconnect', () => {
        if (state.client !== client || state.switching) {
          return;
        }
        if (this.looksSingleSession(state)) {
          this.switchToSingleConnection(state);
        } else {
          this.markOffline(state, new Error('event connection lost'));
        }
      });
      if (state.subscribable.length > 0) {
        await withTimeout(
          client.subscribeCharacteristics(state.subscribable),
          REQUEST_TIMEOUT_MS,
          `${record.name}: subscribing to events`,
        );
      }

      if (trial) {
        this.store.update(record.id, { singleConnection: true });
        await this.store.save();
        this.logger.info(`${record.name} now uses a single connection`);
      }

      const wasOffline = state.status !== 'online';
      state.status = 'online';
      state.failures = 0;
      state.lastError = null;
      if (wasOffline) {
        this.logger.info(
          `${record.name} (${record.host}:${record.port}) connected, ` +
            `${state.devices.size} device(s), ${state.subscribable.length} event subscription(s)`,
        );
      }
      // Only a comeback after a reported loss is an event, not the startup.
      if (state.reportedOffline) {
        state.reportedOffline = false;
        await this.publishStatusEvent(state, 'online');
      }
      await this.publishAll(state);
      if (structureChanged) {
        await this.onDevicesChanged();
      }
    } catch (err) {
      this.markOffline(state, err);
    }
    await this.reportConnectionStatus();
  }

  /** Run a read / write, remembering when it ran (see looksSingleSession). */
  async request(state, promise, label) {
    const pending = withTimeout(promise, REQUEST_TIMEOUT_MS, label);
    state.pendingRequests.add(pending);
    try {
      return await pending;
    } finally {
      state.pendingRequests.delete(pending);
      state.lastRequestAt = performance.now();
    }
  }

  /** Did one of our own requests just make the accessory drop the events? */
  looksSingleSession(state) {
    return (
      !this.stopped &&
      !state.forgetting &&
      !this.store.get(state.id)?.singleConnection &&
      (state.pendingRequests.size > 0 ||
        performance.now() - state.lastRequestAt < SINGLE_SESSION_WINDOW_MS)
    );
  }

  /**
   * Reconnect at once with a single connection for requests and events. The
   * mode is only remembered when that connection works: an accessory that
   * dropped the events because it was unplugged or restarting fails it, and
   * goes through the usual offline / retry path in the default mode.
   */
  switchToSingleConnection(state) {
    this.logger.info(
      `${this.store.get(state.id).name} closed the event connection after a request: ` +
        'trying a single connection',
    );
    const run = async () => {
      // A new session would kill the request still running on its own one.
      await Promise.allSettled([...state.pendingRequests]);
      while (state.connecting) {
        await state.connecting;
      }
      if (this.stopped || !this.store.get(state.id)) {
        return;
      }
      state.trySingleConnection = true;
      await this.connect(state.id);
    };
    state.switching = run().finally(() => {
      state.switching = null;
    });
  }

  async closeClient(state) {
    const client = state.client;
    state.client = null;
    if (!client) {
      return;
    }
    client.removeAllListeners?.();
    try {
      await client.close?.();
    } catch (err) {
      this.logger.debug(`Closing the client of ${state.id} failed: ${err.message}`);
    }
  }

  markOffline(state, err) {
    const record = this.store.get(state.id);
    // While unpairing, the accessory drops our connections on purpose.
    if (!record || this.stopped || state.forgetting) {
      return;
    }
    const wasOnline = state.status === 'online';
    state.status = 'offline';
    state.failures += 1;
    if (wasOnline) {
      state.reportedOffline = true;
      this.publishStatusEvent(state, 'offline').catch(() => {});
    }
    state.lastError = err?.message ?? String(err);
    const delay = RETRY_DELAYS_MS[Math.min(state.failures - 1, RETRY_DELAYS_MS.length - 1)];
    const log = wasOnline || state.failures === 1 ? 'warn' : 'debug';
    this.logger[log](
      `${record.name} (${record.host}:${record.port}) unreachable: ${state.lastError}. ` +
        `Retrying in ${delay / 1000}s`,
    );
    this.closeClient(state).catch(() => {});
    clearTimeout(state.retryTimer);
    state.retryTimer = setTimeout(() => {
      this.retry(state).catch((error) => this.logger.error('Reconnection failed', error));
    }, delay);
    state.retryTimer.unref?.();
    this.reportConnectionStatus().catch(() => {});
  }

  async retry(state) {
    // From the second failure on, the IP address may have changed (DHCP):
    // look the accessory up again through mDNS before reconnecting.
    if (state.failures >= 2) {
      await this.refreshAddresses({ force: false }).catch((err) =>
        this.logger.debug(`Automatic mDNS refresh failed: ${err.message}`),
      );
    }
    await this.connect(state.id);
  }

  /**
   * Map an accessory database to Gladys devices.
   * @returns {boolean} true when the device / feature structure changed
   */
  loadDatabase(state, database, { withValues }) {
    const record = this.store.get(state.id);
    const platformId = platformIdFromDeviceId(state.id);
    const before = this.structureSignature(state);
    for (const externalId of [...this.deviceIndex.keys()]) {
      if (this.deviceIndex.get(externalId).id === state.id) {
        this.deviceIndex.delete(externalId);
      }
    }
    state.devices = new Map();
    state.readable = [];
    state.subscribable = [];
    state.buttons = new Map();
    const accessories = database?.accessories ?? [];
    for (const accessory of accessories) {
      const aid = Number(accessory.aid);
      for (const service of accessory.services ?? []) {
        for (const char of service.characteristics ?? []) {
          if (withValues && char.value !== undefined) {
            state.values.set(charKey(aid, char.iid), char.value);
          }
        }
      }
      const { info, features, buttons, unsupported, unknownCharacteristics } =
        mapAccessory(accessory);
      const logName = info.name ?? `${record?.name} ${aid}`;
      // Logged on each connection (not from the stored database): the type
      // codes tell which HomeKit services a user asks to be supported.
      if (unsupported.length > 0 && withValues) {
        this.logger.info(`${logName}: HomeKit service(s) not supported: ${unsupported.join(', ')}`);
      }
      if (unknownCharacteristics.length > 0 && withValues) {
        this.logger.info(
          `${logName}: vendor characteristic(s) not supported (service/characteristic): ${unknownCharacteristics.join(', ')}`,
        );
      }
      for (const button of buttons) {
        const key = charKey(aid, button.iid);
        state.buttons.set(key, { aid, button });
        if (!state.subscribable.includes(key)) {
          state.subscribable.push(key);
        }
      }
      if (features.length === 0) {
        continue;
      }
      const ids = this.gladys.externalIds(DEVICE_TYPE, `${platformId}-${aid}`);
      const fallbackName = accessories.length > 1 ? `${record?.name} ${aid}` : record?.name;
      const device = {
        aid,
        externalId: ids.device,
        name: info.name ?? fallbackName ?? state.id,
        info,
        features: features.map((feature) => ({ ...feature, externalId: ids.feature(feature.key) })),
      };
      state.devices.set(aid, device);
      this.deviceIndex.set(device.externalId, { id: state.id, aid });
      for (const feature of features) {
        for (const iid of feature.reads) {
          const key = charKey(aid, iid);
          const char = this.findChar(accessory, iid);
          if (char?.perms?.includes('pr') && !state.readable.includes(key)) {
            state.readable.push(key);
          }
        }
        for (const iid of feature.events) {
          const key = charKey(aid, iid);
          if (!state.subscribable.includes(key)) {
            state.subscribable.push(key);
          }
        }
      }
    }
    return before !== this.structureSignature(state);
  }

  findChar(accessory, iid) {
    for (const service of accessory.services ?? []) {
      const char = (service.characteristics ?? []).find((c) => Number(c.iid) === Number(iid));
      if (char) {
        return char;
      }
    }
    return null;
  }

  structureSignature(state) {
    return JSON.stringify(
      [...state.devices.values()].map((d) => [
        d.externalId,
        d.name,
        d.features.map((f) => [f.externalId, f.category, f.type, f.read_only]),
      ]),
    );
  }

  // --- States ----------------------------------------------------------------

  /**
   * Apply characteristic values (event or read result) and publish the Gladys
   * features they change.
   */
  async handleValues(state, characteristics) {
    const touched = new Map(); // aid -> Set(iid)
    for (const char of characteristics) {
      if (char?.aid === undefined || char?.iid === undefined) {
        continue;
      }
      if ((char.status !== undefined && Number(char.status) !== 0) || !('value' in char)) {
        continue;
      }
      const aid = Number(char.aid);
      const iid = Number(char.iid);
      const button = state.buttons.get(charKey(aid, iid));
      if (button) {
        await this.publishButtonEvent(state, button, char.value);
        continue;
      }
      state.values.set(charKey(aid, iid), char.value);
      if (!touched.has(aid)) {
        touched.set(aid, new Set());
      }
      touched.get(aid).add(iid);
    }
    const toPublish = [];
    for (const [aid, iids] of touched) {
      const device = state.devices.get(aid);
      for (const feature of device?.features ?? []) {
        if (feature.reads.some((iid) => iids.has(Number(iid)))) {
          toPublish.push([device, feature]);
        }
      }
    }
    await this.publishFeatures(state, toPublish);
  }

  async publishAll(state) {
    const all = [];
    for (const device of state.devices.values()) {
      for (const feature of device.features) {
        all.push([device, feature]);
      }
    }
    await this.publishFeatures(state, all);
  }

  async publishFeatures(state, pairs) {
    const states = [];
    for (const [device, feature] of pairs) {
      let value;
      try {
        value = feature.read((iid) => state.values.get(charKey(device.aid, iid)));
      } catch (err) {
        this.logger.debug(`Cannot compute ${feature.externalId}: ${err.message}`);
        continue;
      }
      if (value === null || value === undefined || !Number.isFinite(value)) {
        continue;
      }
      states.push({ device_feature_external_id: feature.externalId, state: value });
    }
    // The SDK skips the values Gladys already holds, splits above 100 states
    // and forgets a device's values when the user creates it (Gladys dropped
    // the states sent before). A Gladys-side failure must not be taken for an
    // accessory failure: log it; the SDK forgets the values that did not get
    // through, so the next read publishes them again.
    try {
      await this.gladys.publishChangedStates(states);
    } catch (err) {
      this.logger.warn(`Publishing ${states.length} state(s) to Gladys failed: ${err.message}`);
    }
  }

  /** Read every readable characteristic of an accessory (optionally one aid). */
  async readAll(state, aid) {
    await state.switching;
    if (state.status !== 'online' || !state.client) {
      return;
    }
    const keys = state.readable.filter((key) => aid === undefined || key.startsWith(`${aid}.`));
    const client = state.client;
    try {
      for (const ids of chunk(keys, READ_CHUNK_SIZE)) {
        if (state.client !== client || state.switching) {
          return; // reconnected meanwhile: every value was just read
        }
        const result = await this.request(
          state,
          client.getCharacteristics(ids),
          `${state.id}: reading characteristics`,
        );
        await this.handleValues(state, result?.characteristics ?? []);
      }
    } catch (err) {
      if (state.client === client) {
        this.markOffline(state, err);
      }
    }
  }

  async refreshAll() {
    await Promise.allSettled([...this.states.values()].map((state) => this.readAll(state)));
  }

  // --- Gladys requests -------------------------------------------------------

  /** Discovery payload: every device of every paired accessory. */
  buildDiscoveredDevices() {
    const devices = [];
    for (const state of this.states.values()) {
      const record = this.store.get(state.id);
      for (const device of state.devices.values()) {
        const params = [
          { name: 'HOMEKIT_ID', value: state.id },
          { name: 'HOMEKIT_AID', value: String(device.aid) },
        ];
        if (device.info.manufacturer) {
          params.push({ name: 'MANUFACTURER', value: device.info.manufacturer });
        }
        if (device.info.model ?? record?.model) {
          params.push({ name: 'MODEL', value: device.info.model ?? record.model });
        }
        devices.push({
          name: device.name,
          external_id: device.externalId,
          params,
          features: device.features.map((feature) => {
            const payload = {
              name: feature.name,
              external_id: feature.externalId,
              category: feature.category,
              type: feature.type,
              min: feature.min,
              max: feature.max,
              read_only: feature.read_only,
              has_feedback: feature.has_feedback,
              keep_history: true,
            };
            if (feature.unit) payload.unit = feature.unit;
            if (feature.step) payload.step = feature.step;
            return payload;
          }),
        });
      }
    }
    return devices;
  }

  route(deviceExternalId) {
    const route = this.deviceIndex.get(deviceExternalId);
    if (!route) {
      return null;
    }
    const state = this.states.get(route.id);
    const device = state?.devices.get(route.aid);
    return device ? { state, device, record: this.store.get(route.id) } : null;
  }

  async requireOnline(state, record) {
    await state.switching;
    if (state.status !== 'online' || !state.client) {
      throw new Error(
        `${record?.name ?? state.id} is unreachable` +
          (state.lastError ? ` (${state.lastError})` : ''),
      );
    }
  }

  async setValue(device, feature, value) {
    const target = this.route(device.external_id);
    if (!target) {
      throw new Error(`Unknown HomeKit device ${device.external_id}`);
    }
    const { state, record } = target;
    const descriptor = target.device.features.find((f) => f.externalId === feature.external_id);
    if (!descriptor?.write) {
      throw new Error(`${feature.external_id} is read-only`);
    }
    await this.requireOnline(state, record);
    const { aid } = target.device;
    const get = (iid) => state.values.get(charKey(aid, iid));
    const writes = descriptor.write(value, get);
    const payload = Object.fromEntries(
      Object.entries(writes).map(([iid, hapValue]) => [charKey(aid, iid), hapValue]),
    );
    const client = state.client;
    let response;
    try {
      response = await this.request(
        state,
        client.setCharacteristics(payload),
        `${record.name}: writing`,
      );
    } catch (err) {
      if (state.client === client && !err.statusCode) {
        // Network error: the accessory is gone, reconnect in the background.
        this.markOffline(state, err);
      }
      throw err;
    }
    const failed = (response?.characteristics ?? []).filter(
      (c) => c.status !== undefined && Number(c.status) !== 0,
    );
    if (failed.length > 0) {
      throw new Error(`${record.name} refused the command (HAP status ${failed[0].status})`);
    }

    for (const [iid, hapValue] of Object.entries(writes)) {
      state.values.set(charKey(aid, iid), hapValue);
    }
    // Publish what the accessory now reports when the write touched the
    // characteristics the feature is read from; otherwise (cover open/stop/
    // close commands) publish the command itself.
    const writtenIids = Object.keys(writes).map(Number);
    const readsWritten = descriptor.reads.some((iid) => writtenIids.includes(Number(iid)));
    const confirmed = readsWritten ? descriptor.read(get) : null;
    const published = Number.isFinite(confirmed) ? confirmed : Number(value);
    // Always sent, even when unchanged: it confirms the command to Gladys.
    // Forgetting first keeps the SDK's memory in step with what was sent.
    this.gladys.forgetPublishedStates(descriptor.externalId);
    await this.gladys.publishChangedStates([
      { device_feature_external_id: descriptor.externalId, state: published },
    ]);
  }

  async poll(device) {
    const target = this.route(device.external_id);
    if (target) {
      await this.readAll(target.state, target.device.aid);
    }
  }

  // --- Discovery & pairing ---------------------------------------------------

  /**
   * Browse `_hap._tcp` through the Gladys core and refresh the address of the
   * paired accessories that moved.
   * @returns {Promise<Array>} parsed accessories
   */
  async refreshAddresses({ force = true } = {}) {
    if (!force && Date.now() - this.lastAutoScanAt < AUTO_SCAN_INTERVAL_MS) {
      return null;
    }
    this.lastAutoScanAt = Date.now();
    const raw = await this.gladys.scanNetwork('mdns', {
      timeoutSeconds: this.config.scan_timeout,
    });
    const accessories = parseMdnsResults(raw);
    let changed = false;
    for (const found of accessories) {
      const record = this.store.get(found.id);
      if (!record) {
        continue;
      }
      if (record.host !== found.host || record.port !== found.port) {
        this.logger.info(
          `${record.name} moved from ${record.host}:${record.port} to ${found.host}:${found.port}`,
        );
        this.store.update(found.id, { host: found.host, port: found.port });
        changed = true;
        const state = this.ensureState(found.id);
        if (state.status === 'online') {
          this.connect(found.id).catch(() => {});
        }
      }
      if (found.configNumber && record.configNumber !== found.configNumber) {
        // c# changed: the accessory database changed (device added to a bridge…).
        this.store.update(found.id, { configNumber: found.configNumber });
        changed = true;
        if (this.ensureState(found.id).status === 'online') {
          this.connect(found.id).catch(() => {});
        }
      }
    }
    if (changed) {
      await this.store.save();
    }
    return accessories;
  }

  /** Discovery requested by Gladys: refresh addresses, reconnect, publish. */
  async scan() {
    let accessories = [];
    try {
      accessories = (await this.refreshAddresses({ force: true })) ?? [];
    } catch (err) {
      this.logger.warn(`mDNS scan through Gladys failed: ${err.message}`);
    }
    const unpaired = accessories.filter((a) => !a.paired && !this.store.get(a.id));
    if (unpaired.length > 0) {
      this.logger.info(
        `${unpaired.length} HomeKit accessory(ies) ready to pair: ` +
          unpaired.map((a) => `${a.name} [${a.id}]`).join(', '),
      );
    }
    await Promise.allSettled(
      [...this.states.values()]
        .filter((state) => state.status !== 'online')
        .map((state) => this.connect(state.id)),
    );
    return accessories;
  }

  /** Human-readable list of the HomeKit accessories found on the network. */
  async listAccessories() {
    const accessories = await this.refreshAddresses({ force: true });
    if (accessories.length === 0) {
      return {
        en: 'No HomeKit accessory found. Check that it is powered on, on the same network as Gladys, and not paired with another controller.',
        fr: "Aucun accessoire HomeKit trouvé. Vérifiez qu'il est allumé, sur le même réseau que Gladys, et non appairé à un autre contrôleur.",
        de: 'Kein HomeKit-Zubehör gefunden. Prüfe, ob es eingeschaltet ist, sich im selben Netzwerk wie Gladys befindet und nicht mit einem anderen Controller gekoppelt ist.',
        es: 'No se ha encontrado ningún accesorio HomeKit. Asegúrese de que está encendido, en la misma red que Gladys y no emparejado con otro controlador.',
      };
    }
    const status = (a, lang) => {
      if (this.store.get(a.id)) return PAIRING_STATUS.gladys[lang];
      if (a.paired) return PAIRING_STATUS.elsewhere[lang];
      return PAIRING_STATUS.ready[lang];
    };
    const lines = (lang) =>
      accessories
        .slice(0, 15)
        .map((a) => `${a.name} (${a.categoryLabel}) - ${a.id} - ${a.host} - ${status(a, lang)}`)
        .join(' | ');
    const more = accessories.length > 15 ? ` (+${accessories.length - 15})` : '';
    return {
      en: `${accessories.length} accessory(ies): ${lines('en')}${more}`,
      fr: `${accessories.length} accessoire(s) : ${lines('fr')}${more}`,
      de: `${accessories.length} Zubehörteil(e): ${lines('de')}${more}`,
      es: `${accessories.length} accesorio(s): ${lines('es')}${more}`,
    };
  }

  /**
   * Pair a new accessory with its setup code.
   * @param {object} fields action fields: `accessory` (id, name, IP or IP:port), `setup_code`
   */
  async pair({ accessory, setup_code: setupCode }) {
    const pin = normalizeSetupCode(setupCode);
    let target = parseHostPort(accessory);
    if (!target) {
      const found = findAccessory(await this.refreshAddresses({ force: true }), accessory);
      if (!found) {
        throw new Error(
          `HomeKit accessory "${accessory}" not found. Run "Search for accessories" first, ` +
            'or type its address as IP:port.',
        );
      }
      if (this.store.get(found.id)) {
        throw new Error(`${found.name} is already paired with Gladys.`);
      }
      if (found.paired) {
        throw new Error(
          `${found.name} is already paired with another controller (Apple Home, Home Assistant…). ` +
            'Remove it there first, or reset the accessory.',
        );
      }
      target = found;
    }

    const name = target.name ?? target.host;
    this.logger.info(`Pairing ${name} (${target.host}:${target.port})...`);
    const client = this.clientFactory.create({
      id: target.id,
      host: target.host,
      port: target.port,
    });
    try {
      await withTimeout(
        client.pairSetup(pin, pairMethodFor(target.featureFlags)),
        PAIRING_TIMEOUT_MS,
        `Pairing ${name}`,
      );
    } finally {
      await Promise.resolve(client.close?.()).catch(() => {});
    }
    const pairingData = client.getLongTermData();
    const id = normalizeDeviceId(target.id ?? deviceIdFromPairingData(pairingData));
    if (!pairingData || !id) {
      throw new Error(`Pairing ${name} returned no pairing data`);
    }
    this.store.set({
      id,
      name: target.name ?? id,
      host: target.host,
      port: target.port,
      model: target.model ?? null,
      category: target.category ?? null,
      featureFlags: target.featureFlags ?? 0,
      configNumber: target.configNumber ?? 0,
      pairingData,
      pairedAt: new Date().toISOString(),
    });
    await this.store.save();
    this.logger.info(`${name} paired`);

    // connect() publishes the new devices (structure change) once connected.
    const state = this.ensureState(id);
    await this.connect(id);
    const count = state.devices.size;
    return {
      en: `${name} paired: ${count} device(s) are waiting in the Discover tab.`,
      fr: `${name} appairé : ${count} appareil(s) vous attendent dans l'onglet Découverte.`,
      de: `${name} gekoppelt: ${count} Gerät(e) warten in der Registerkarte „Entdecken“ auf dich.`,
      es: `${name} emparejado: ${count} dispositivo(s) le esperan en la pestaña «Descubrir».`,
    };
  }

  /** Remove the pairing of the accessory owning a Gladys device. */
  async unpair(deviceExternalId) {
    const target = this.route(deviceExternalId);
    if (!target) {
      throw new Error('Unknown HomeKit device');
    }
    const { state, record } = target;
    await state.switching;
    state.forgetting = true;
    let reached = true;
    try {
      await this.requireOnline(state, record);
      await withTimeout(
        state.client.removePairing(record.pairingData.iOSDevicePairingID),
        REQUEST_TIMEOUT_MS,
        `${record.name}: removing the pairing`,
      );
    } catch (err) {
      reached = false;
      this.logger.warn(`${record.name}: could not remove the pairing on the accessory`, err);
    }
    await this.forget(state);
    this.logger.info(`${record.name} unpaired`);
    await this.onDevicesChanged();
    if (reached) {
      return {
        en: `${record.name} unpaired. You can now delete its devices from Gladys.`,
        fr: `${record.name} désappairé. Vous pouvez maintenant supprimer ses appareils dans Gladys.`,
        de: `${record.name} entkoppelt. Du kannst seine Geräte jetzt in Gladys löschen.`,
        es: `${record.name} desemparejado. Ahora puede eliminar sus dispositivos en Gladys.`,
      };
    }
    return {
      en: `${record.name} removed from Gladys, but the accessory could not be reached: reset it before pairing it again.`,
      fr: `${record.name} retiré de Gladys, mais l'accessoire était injoignable : réinitialisez-le avant de l'appairer à nouveau.`,
      de: `${record.name} aus Gladys entfernt, aber das Zubehör war nicht erreichbar: Setze es zurück, bevor du es erneut koppelst.`,
      es: `${record.name} eliminado de Gladys, pero el accesorio no estaba accesible: restablézcalo antes de volver a emparejarlo.`,
    };
  }

  async forget(state) {
    clearTimeout(state.retryTimer);
    await this.closeClient(state);
    for (const device of state.devices.values()) {
      this.deviceIndex.delete(device.externalId);
      for (const feature of device.features) {
        this.gladys.forgetPublishedStates(feature.externalId);
      }
    }
    this.states.delete(state.id);
    this.store.delete(state.id);
    await this.store.save();
    await this.reportConnectionStatus();
  }

  /** Make the accessory owning a Gladys device signal itself. */
  async identify(deviceExternalId) {
    const target = this.route(deviceExternalId);
    if (!target) {
      throw new Error('Unknown HomeKit device');
    }
    const { state, device, record } = target;
    if (!device.info.identifyIid) {
      return {
        en: 'This accessory has no way to signal itself.',
        fr: 'Cet accessoire ne peut pas se signaler.',
        de: 'Dieses Zubehör kann sich nicht bemerkbar machen.',
        es: 'Este accesorio no puede hacerse notar.',
      };
    }
    await this.requireOnline(state, record);
    await this.request(
      state,
      state.client.setCharacteristics({ [charKey(device.aid, device.info.identifyIid)]: true }),
      `${record.name}: identify`,
    );
    return {
      en: `Look around: ${device.name} is signalling itself.`,
      fr: `Regardez autour de vous : ${device.name} se signale.`,
      de: `Sieh dich um: ${device.name} macht sich bemerkbar.`,
      es: `Mire a su alrededor: ${device.name} se está haciendo notar.`,
    };
  }

  // --- Scene triggers ----------------------------------------------------------

  /** A button of an accessory was pressed: fire the `button_pressed` trigger. */
  async publishButtonEvent(state, { aid, button }, value) {
    const press = BUTTON_PRESS[Number(value)];
    // Reads of a ProgrammableSwitchEvent return null: only events count.
    if (value === null || value === undefined || !press) {
      return;
    }
    const device = state.devices.get(aid);
    const accessory = device?.name ?? this.store.get(state.id)?.name ?? state.id;
    await this.publishSceneEvent(SCENE_TRIGGERS.BUTTON_PRESSED, {
      device: device?.externalId ?? null,
      press,
      button_index: button.index,
      accessory,
      button: button.name ?? String(button.index),
      doorbell: button.doorbell,
    });
    // Same press on the button feature, for the "device state" scene trigger
    // and the dashboard. publishState, not publishChangedStates: two single
    // presses in a row are two presses.
    const feature = device?.features.find((f) => f.key === String(button.iid));
    const featureValue = buttonFeatureValue(button, value);
    if (!feature || featureValue === null || !this.gladys.connected) {
      return;
    }
    try {
      await this.gladys.publishState(feature.externalId, featureValue);
    } catch (err) {
      // Typically the device is not created in Gladys yet.
      this.logger.debug(`Button state ${feature.externalId} not published: ${err.message}`);
    }
  }

  /** An accessory went offline or came back: one event per Gladys device. */
  async publishStatusEvent(state, status) {
    const devices = [...state.devices.values()];
    const targets =
      devices.length > 0
        ? devices.map((d) => ({ device: d.externalId, accessory: d.name }))
        : [{ device: null, accessory: this.store.get(state.id)?.name ?? state.id }];
    for (const target of targets) {
      await this.publishSceneEvent(SCENE_TRIGGERS.STATUS, { ...target, status });
    }
  }

  async publishSceneEvent(key, data) {
    if (!this.gladys.connected) {
      return;
    }
    try {
      await this.gladys.publishSceneEvent(key, data);
    } catch (err) {
      this.logger.warn(`Scene event ${key} not delivered to Gladys: ${err.message}`);
    }
  }

  // --- Dashboard widget ------------------------------------------------------

  /** Content of the `accessories` dashboard widget. */
  buildAccessoriesWidget() {
    const accessories = [...this.states.values()].map((state) => ({
      name: this.store.get(state.id)?.name ?? state.id,
      online: state.status === 'online',
    }));
    return accessoriesWidget(accessories);
  }

  /** Reconnect every unreachable accessory now (widget button). */
  async reconnectOffline() {
    const offline = [...this.states.values()].filter((state) => state.status !== 'online');
    await Promise.allSettled(offline.map((state) => this.connect(state.id)));
    const still = offline.filter((state) => state.status !== 'online').length;
    return {
      en: `${offline.length - still}/${offline.length} accessory(ies) reconnected`,
      fr: `${offline.length - still}/${offline.length} accessoire(s) reconnecté(s)`,
      de: `${offline.length - still}/${offline.length} Zubehörteil(e) wieder verbunden`,
      es: `${offline.length - still}/${offline.length} accesorio(s) reconectado(s)`,
    };
  }

  // --- Status ----------------------------------------------------------------

  async reportConnectionStatus() {
    const states = [...this.states.values()];
    const offline = states.filter((state) => state.status !== 'online');
    const names = offline.map((state) => this.store.get(state.id)?.name ?? state.id).join(', ');
    const ratio = `${offline.length}/${states.length}`;
    // Messages are limited to 200 characters per language.
    const status =
      offline.length === 0
        ? { connected: true }
        : {
            connected: false,
            message: {
              en: `${ratio} HomeKit accessory(ies) unreachable: ${names}`.slice(0, 200),
              fr: `${ratio} accessoire(s) HomeKit injoignable(s) : ${names}`.slice(0, 200),
              de: `${ratio} HomeKit-Zubehörteil(e) nicht erreichbar: ${names}`.slice(0, 200),
              es: `${ratio} accesorio(s) HomeKit inaccesible(s): ${names}`.slice(0, 200),
            },
          };
    const signature = JSON.stringify(status);
    if (signature === this.lastConnectionStatus || !this.gladys.connected) {
      return;
    }
    this.lastConnectionStatus = signature;
    try {
      await this.gladys.setConnectionStatus(status.connected, status.message);
    } catch (err) {
      this.lastConnectionStatus = null;
      this.logger.debug(`setConnectionStatus failed: ${err.message}`);
    }
    // The widget shows the same online / offline list: ask for a re-pull.
    try {
      this.gladys.requestWidgetRefresh(WIDGETS.ACCESSORIES);
    } catch (err) {
      this.logger.debug(`requestWidgetRefresh failed: ${err.message}`);
    }
  }
}
