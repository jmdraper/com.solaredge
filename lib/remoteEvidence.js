/*
Copyright 2026, Jonathan Draper

This file is part of com.solaredge.

com.solaredge is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

com.solaredge is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with com.solaredge.  If not, see <http://www.gnu.org/licenses/>.
*/

'use strict';

/*
Fork only (jmdraper/com.solaredge, branch remote-control-evidence), not part of the pull request:
evidence of what the battery's remote control does while the override is on, in the app log in
the capture format (lib/captureLog.js), so a diagnostics report of a supervised session holds it.

Per command (a write, keep-alive or release of the battery control): the inverter's power control
and export settings and its storage mode before, every register written, and 5 s later the
storage mode, command, battery power, state of charge and meter power. Per session (the override
turned on, off): the settings again, with the models and firmware.
*/

const captureLog = require('./captureLog');
const { toRuns } = require('./registerCapture');

const core = captureLog('SOLAREDGE-EVIDENCE');

const READ_BACK = 5000; // ms after a command
// export control (0xE000), site limit (0xE002), reactive power config (0xF104), advanced power control (0xF142)
const SETTINGS = [[0xe000, 1], [0xe002, 2], [0xf104, 2], [0xf142, 2]];
// storage control mode (0xE004), default command (0xE00A)
const STORAGE = [[0xe004, 1], [0xe00a, 1]];
// storage control mode (0xE004), command (0xE00D)
const AFTER = [[0xe004, 1], [0xe00d, 1]];
// charge limit (0xE00E) and discharge limit (0xE010): float32, low word first
const LIMITS = { 0xe00e: 1, 0xe010: -1 };

const hex = (address) => address.toString(16);

/** The registers of `ranges` ([address, count]) as runs (registerCapture.toRuns); the error text when a read fails. */
const readRuns = async (client, ranges) => {
  try {
    const registers = new Map();
    for (const [address, count] of ranges) {
      const words = await client.readRegisters(address, count); // eslint-disable-line no-await-in-loop
      for (let i = 0; i < count; i += 1) registers.set(address + i, words.readUInt16BE(i * 2));
    }
    return toRuns(registers);
  } catch (error) {
    return error.message;
  }
};

/** The setpoint a command wrote (W, + charges), from the charge or discharge limit; undefined without one. */
const setpointOf = (writes) => {
  const limit = writes.find((write) => LIMITS[parseInt(write.address, 16)] && write.words.length === 2);
  if (!limit) return undefined;
  const bytes = Buffer.alloc(4);
  bytes.writeUInt16BE(limit.words[1], 0);
  bytes.writeUInt16BE(limit.words[0], 2);
  return Math.round(bytes.readFloatBE(0)) * LIMITS[parseInt(limit.address, 16)];
};

/** The devices of `driverId` at the same address as `device`; none outside Homey. */
const neighbours = (device, driverId) => {
  try {
    return device.homey.drivers.getDriver(driverId).getDevices()
      .filter((other) => other.getSetting('host') === device.getSetting('host'));
  } catch {
    return [];
  }
};

const active = (device) => device.getSetting('remoteControlOverride') === true && Boolean(device.client);

/** `client` that also notes each write in the commands `device` is recording (command()). */
const recording = (client, device) => ({
  ...client,
  writeRegister: async (address, value) => {
    device.evidenceWrites?.forEach((writes) => writes.push({ address: hex(address), words: [value & 0xffff] }));
    return client.writeRegister(address, value);
  },
  writeRegisters: async (address, words) => {
    device.evidenceWrites?.forEach((writes) => writes.push({ address: hex(address), words: words.map((word) => word & 0xffff) }));
    return client.writeRegisters(address, words);
  },
});

/** Log `record` with what the battery shows 5 s after its command. */
const readBack = (device, client, record) => {
  device.homey.setTimeout(async () => {
    const after = {
      at: new Date().toISOString(),
      registers: await readRuns(client, AFTER),
      batteryPower: device.getCapabilityValue('measure_power'),
      soc: device.getCapabilityValue('measure_battery'),
      meters: neighbours(device, 'meter_modbus').map((meter) => ({ name: meter.getName(), power: meter.getCapabilityValue('measure_power') })),
    };
    core.write('remoteCommand', { ...record, after }, (line) => device.log(line), { why: record.kind });
  }, READ_BACK);
};

/**
 * Run `run` (a write, keep-alive or release of the battery control) and log what it did, while the
 * override is on. A keep-alive that wrote nothing is not logged.
 * @param {string} kind 'write', 'keepAlive', 'release' or 'overrideOff'
 * @param {object} [values] what a write was asked
 */
const command = async (device, kind, run, values) => {
  if (!active(device)) return run();
  const { client } = device;
  const record = {
    kind,
    at: new Date().toISOString(),
    mode: device.getCapabilityValue('target_power_mode'),
    values,
    before: await readRuns(client, [...SETTINGS, ...STORAGE]),
  };
  const writes = [];
  if (!device.evidenceWrites) device.evidenceWrites = new Set(); // eslint-disable-line no-param-reassign
  device.evidenceWrites.add(writes);
  try {
    return await run();
  } catch (error) {
    record.error = error.message;
    throw error;
  } finally {
    device.evidenceWrites.delete(writes);
    if (kind !== 'keepAlive' || writes.length) readBack(device, client, { ...record, writes, setpoint: setpointOf(writes) });
  }
};

/** The settings at the start or end of a session (the override turned on or off), with the models and firmware. */
const session = async (device, phase) => {
  if (!device.client) return;
  const identity = (unit) => ({
    name: unit.getName(),
    manufacturer: unit.getSetting('manufacturer'),
    model: unit.getSetting('deviceModel'),
    firmware: unit.getSetting('firmware'),
  });
  core.write('remoteSession', {
    phase,
    at: new Date().toISOString(),
    version: device.homey.manifest.version,
    settings: await readRuns(device.client, SETTINGS),
    battery: identity(device),
    inverters: neighbours(device, 'inverter_modbus').map(identity),
  }, (line) => device.log(line), { why: phase });
};

/** The records of a diagnostics report, in the order logged (captureLog parse). */
const parseLog = (text) => core.parse(text);

module.exports = {
  recording, command, session, parseLog,
};
