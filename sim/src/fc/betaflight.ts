/**
 * TypeScript wrapper around the Betaflight SITL WASM module
 * (betaflight-sitl-wasm repo, GPLv3 — loaded at runtime as a separate asset).
 *
 * Lockstep contract:
 *  - write sensor state into `state` (see StateIndex), RC into `rc`
 *  - call step(dtUs) to advance the virtual clock and run the scheduler
 *  - read normalized motor outputs [0,1] from `motors`
 *  - step() returning -1 means the firmware requested a reboot (CLI save);
 *    the wrapper re-inits automatically and the caller just continues.
 */

export const enum StateIndex {
  GYRO_ROLL = 0, // rad/s, NED body
  GYRO_PITCH = 1,
  GYRO_YAW = 2,
  ACC_X = 3, // m/s², NED body (at rest: ACC_Z = -9.81)
  ACC_Y = 4,
  ACC_Z = 5,
  QUAT_W = 6, // attitude quaternion, w,x,y,z
  QUAT_X = 7,
  QUAT_Y = 8,
  QUAT_Z = 9,
  BARO_PA = 10, // pressure in Pa
}

// Minimal surface of the Emscripten module we rely on.
interface BfModule {
  _bf_init(): void;
  _bf_step(dtUs: number): number;
  _bf_rc_frame(): void;
  _bf_armed(): number;
  _bf_crashflip_active(): number;
  _bf_arming_disable_flags(): number;
  _bf_micros(): number;
  _bf_reset_pending(): number;
  _bf_state_ptr(): number;
  _bf_rc_ptr(): number;
  _bf_motors_ptr(): number;
  _bf_serial_buf_ptr(): number;
  _bf_serial_rx(port: number, len: number): number;
  _bf_serial_tx(port: number, max: number): number;
  _bf_serial_is_open(port: number): number;
  _bf_task_runcount(taskId: number): number;
  _bf_sensors_mask(): number;
  _bf_rc_data(i: number): number;
  _bf_rc_command(i: number): number;
  _bf_set_motor_rpm(motor: number, rpm: number): void;
  _bf_set_battery(voltage: number, current: number): void;
  _bf_battery_voltage(): number;
  _bf_battery_voltage_latest(): number;
  _bf_battery_cells(): number;
  _bf_battery_current(): number;
  _bf_battery_mah(): number;
  _bf_battery_state(): number;
  _bf_gyro_prefilter(axis: number): number;
  _bf_motor_hz(motor: number): number;
  _bf_gyro_postfilter(axis: number): number;
  _bf_osd_ptr(): number;
  _bf_osd_rows(): number;
  _bf_osd_cols(): number;
  _bf_osd_frame(): number;
  HEAPU8: Uint8Array;
  HEAPU16: Uint16Array;
  HEAPF32: Float32Array;
  HEAPF64: Float64Array;
  FS: {
    readFile(path: string): Uint8Array;
    writeFile(path: string, data: Uint8Array): void;
    analyzePath(path: string): { exists: boolean };
    readdir(path: string): string[];
    stat(path: string): { size: number };
    open(path: string, flags: string): unknown;
    read(stream: unknown, buffer: Uint8Array, offset: number, length: number, position: number): number;
    close(stream: unknown): void;
  };
}

export interface BetaflightOptions {
  /** Pre-existing eeprom.bin contents to restore before init. */
  eeprom?: Uint8Array;
  onPrint?: (text: string) => void;
  onPrintErr?: (text: string) => void;
}

const MSP_PORT = 0;

export class Betaflight {
  private mod: BfModule;
  /** Sensor state in — see StateIndex. */
  state!: Float64Array;
  /** RC channels in, raw 1000..2000, AETR + AUX1.. order. */
  rc!: Uint16Array;
  /** Motor outputs, normalized [0,1]. */
  motors!: Float32Array;
  private xfer!: Uint8Array;
  /** Incremented every time the firmware soft-reboots (CLI save/exit). */
  rebootCount = 0;

  private constructor(mod: BfModule) {
    this.mod = mod;
    this.refreshViews();
  }

  /**
   * `factory` is the createBetaflightModule() default export of bf_sitl.mjs.
   * Passed in (rather than imported here) so workers can import it from the
   * served /bf/ URL while node tests import the dist file directly.
   */
  static async create(
    factory: (opts: object) => Promise<unknown>,
    opts: BetaflightOptions = {},
  ): Promise<Betaflight> {
    const mod = (await factory({
      print: opts.onPrint ?? ((t: string) => console.log('[bf]', t)),
      printErr: opts.onPrintErr ?? ((t: string) => console.warn('[bf!]', t)),
    })) as BfModule;
    if (opts.eeprom) {
      mod.FS.writeFile('/eeprom.bin', opts.eeprom);
    }
    const bf = new Betaflight(mod);
    mod._bf_init();
    bf.refreshViews();
    return bf;
  }

  /** Heap views go stale if WASM memory grows; re-grab after init/reboot. */
  private refreshViews(): void {
    const m = this.mod;
    this.state = new Float64Array(m.HEAPF64.buffer, m._bf_state_ptr(), 11);
    this.rc = new Uint16Array(m.HEAPU16.buffer, m._bf_rc_ptr(), 16);
    this.motors = new Float32Array(m.HEAPF32.buffer, m._bf_motors_ptr(), 8);
    this.xfer = new Uint8Array(m.HEAPU8.buffer, m._bf_serial_buf_ptr(), 4096);
  }

  /** Advance virtual time; handles firmware-requested reboots transparently. */
  step(dtUs: number): void {
    if (this.mod._bf_step(dtUs) === -1) {
      this.mod._bf_init();
      this.rebootCount++;
      this.refreshViews();
      this.mod._bf_rc_frame();
    }
  }

  /** Mark the RC buffer as a fresh frame (call at your radio frame rate). */
  rcFrame(): void {
    this.mod._bf_rc_frame();
  }

  /** Cold boot after a power loss (brownout): same path as a soft reboot.
   *  The motor output buffer is cleared — real ESCs failsafe to motors-off
   *  on DShot signal loss and stay off until the booted mixer writes again;
   *  without this the stale pre-brownout outputs (often full throttle)
   *  re-slam the dead pack and cause a reboot storm. */
  powerCycle(): void {
    this.mod._bf_init();
    this.rebootCount++;
    this.refreshViews();
    this.motors.fill(0);
    this.mod._bf_rc_frame();
  }

  get armed(): boolean {
    return this.mod._bf_armed() === 1;
  }

  get crashFlipActive(): boolean {
    return this.mod._bf_crashflip_active() === 1;
  }

  get armingDisableFlags(): number {
    return this.mod._bf_arming_disable_flags();
  }

  get microsVirtual(): number {
    return this.mod._bf_micros();
  }

  rcCommand(axis: number): number {
    return this.mod._bf_rc_command(axis);
  }

  taskRunCount(taskId: number): number {
    return this.mod._bf_task_runcount(taskId);
  }

  /** Inject synthetic eRPM telemetry (mechanical rpm) for one motor. */
  setMotorRpm(motor: number, rpm: number): void {
    this.mod._bf_set_motor_rpm(motor, rpm);
  }

  /** Inject terminal pack voltage/current at the simulated FC ADC boundary. */
  setBattery(voltage: number, current: number): void {
    this.mod._bf_set_battery(voltage, current);
  }

  /** Betaflight-filtered centivolts, not the physics-side source value. */
  get batteryVoltageCentiVolts(): number { return this.mod._bf_battery_voltage(); }
  get batteryVoltageLatestCentiVolts(): number { return this.mod._bf_battery_voltage_latest(); }
  get batteryCellCount(): number { return this.mod._bf_battery_cells(); }
  /** Betaflight-filtered centiamps. */
  get batteryCurrentCentiAmps(): number { return this.mod._bf_battery_current(); }
  get batteryMahDrawn(): number { return this.mod._bf_battery_mah(); }
  get batteryState(): number { return this.mod._bf_battery_state(); }

  motorHz(motor: number): number {
    return this.mod._bf_motor_hz(motor);
  }

  gyroPrefilter(axis: number): number {
    return this.mod._bf_gyro_prefilter(axis);
  }

  gyroPostfilter(axis: number): number {
    return this.mod._bf_gyro_postfilter(axis);
  }

  // ---- OSD (virtual character grid drawn by the real osd.c) ----

  get osdRows(): number {
    return this.mod._bf_osd_rows();
  }

  get osdCols(): number {
    return this.mod._bf_osd_cols();
  }

  /** Bumped whenever grid content changes; redraw only when it moves. */
  get osdFrame(): number {
    return this.mod._bf_osd_frame();
  }

  /** Live view into the rows×cols MAX7456-style char grid (row-major). */
  osdGrid(): Uint8Array {
    const n = this.osdRows * this.osdCols;
    return new Uint8Array(this.mod.HEAPU8.buffer, this.mod._bf_osd_ptr(), n);
  }

  readEeprom(): Uint8Array {
    return this.mod.FS.readFile('/eeprom.bin');
  }

  /** Newest virtual Blackbox log on MEMFS, if any. */
  readLatestBlackbox(): { name: string; data: Uint8Array } | null {
    const logs = this.mod.FS.readdir('/')
      .filter((f) => /^LOG\d{5}\.BF(?:L)?$/.test(f))
      .sort();
    if (!logs.length) return null;
    const name = logs[logs.length - 1];
    return { name, data: this.mod.FS.readFile('/' + name) };
  }

  /** Read only bytes appended since the caller's last cursor. A new log name
   * resets the offset to zero, allowing an arm/model switch to begin a clean
   * stream without losing its header. */
  readLatestBlackboxChunk(
    previousName: string | null,
    previousOffset: number,
  ): { name: string; offset: number; size: number; data: Uint8Array } | null {
    const logs = this.mod.FS.readdir('/')
      .filter((file) => /^LOG\d{5}\.BF(?:L)?$/.test(file))
      .sort();
    if (!logs.length) return null;
    const name = logs[logs.length - 1];
    const path = `/${name}`;
    const size = this.mod.FS.stat(path).size;
    const offset = name === previousName && previousOffset <= size ? previousOffset : 0;
    const data = new Uint8Array(Math.max(0, size - offset));
    if (data.length) {
      const stream = this.mod.FS.open(path, 'r');
      try {
        let read = 0;
        while (read < data.length) {
          const count = this.mod.FS.read(stream, data, read, data.length - read, offset + read);
          if (count <= 0) break;
          read += count;
        }
        if (read !== data.length) throw new Error(`short Blackbox read: ${read}/${data.length}`);
      } finally {
        this.mod.FS.close(stream);
      }
    }
    return { name, offset, size, data };
  }

  // ---- serial / CLI ----

  serialWrite(text: string | Uint8Array): void {
    const bytes = typeof text === 'string' ? new TextEncoder().encode(text) : text;
    for (let off = 0; off < bytes.length; off += 4096) {
      const chunk = bytes.subarray(off, off + 4096);
      this.xfer.set(chunk, 0);
      this.mod._bf_serial_rx(MSP_PORT, chunk.length);
    }
  }

  serialRead(): Uint8Array {
    const out: number[] = [];
    for (;;) {
      const n = this.mod._bf_serial_tx(MSP_PORT, 4096);
      if (n <= 0) break;
      out.push(...this.xfer.subarray(0, n));
    }
    return new Uint8Array(out);
  }

  /**
   * Run a CLI interaction: send `command` (newline appended), step the sim
   * `settleMs` of virtual time so the serial task processes it, return output.
   * Caller must already have entered CLI mode via cliEnter().
   */
  cliCommand(command: string, settleMs = 100, dtUs = 125): string {
    this.serialWrite(command.endsWith('\n') ? command : command + '\n');
    this.run(settleMs, dtUs);
    return new TextDecoder().decode(this.serialRead());
  }

  // The firmware enters CLI only after 100 ms of serial *inactivity*
  // following '#' (msp_serial.c pendingRequest debounce) — settle must
  // comfortably exceed that or subsequent command bytes reset the timer
  // and get eaten before CLI mode engages.
  cliEnter(settleMs = 300): string {
    this.serialWrite('#');
    this.run(settleMs);
    return new TextDecoder().decode(this.serialRead());
  }

  /** Step `ms` of virtual time in dtUs increments (no RC refresh). */
  run(ms: number, dtUs = 125): void {
    const steps = Math.round((ms * 1000) / dtUs);
    for (let i = 0; i < steps; i++) {
      this.step(dtUs);
    }
  }
}
