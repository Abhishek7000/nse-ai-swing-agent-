import { EventEmitter } from "node:events";

function indiaTimeParts(timestamp) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(timestamp)).map(({ type, value }) => [type, value]));
  return parts;
}

function dueScanSlots(timestamp) {
  const { year, month, day, weekday, hour, minute } = indiaTimeParts(timestamp);
  if (["Sat", "Sun"].includes(weekday)) return [];
  const date = `${year}-${month}-${day}`;
  const h = Number(hour);
  const m = Number(minute);
  const slots = [];
  if (m === 15 && h >= 10 && h <= 15) slots.push({ type: "hourly", key: `${date}:hourly:${h}` });
  if (h === 15 && m === 45) slots.push({ type: "daily", key: `${date}:daily` });
  return slots;
}

class ScanScheduler extends EventEmitter {
  constructor({ run, intervalMs = 15_000, now = Date.now, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval }) {
    super();
    if (typeof run !== "function") throw new TypeError("Scheduled scan callback is required.");
    this.run = run;
    this.intervalMs = intervalMs;
    this.now = now;
    this.setIntervalImpl = setIntervalImpl;
    this.clearIntervalImpl = clearIntervalImpl;
    this.timer = null;
    this.seen = new Set();
    this.running = false;
    this.lastRun = null;
    this.lastError = null;
  }

  start() {
    if (this.timer) return;
    this.timer = this.setIntervalImpl(() => { this.tick().catch(() => {}); }, this.intervalMs);
    this.timer?.unref?.();
  }

  async tick() {
    const now = this.now();
    const slots = dueScanSlots(now);
    for (const slot of slots) {
      if (this.seen.has(slot.key)) continue;
      this.seen.add(slot.key);
      if (this.running) {
        this.emit("skipped", { ...slot, reason: "A previous scheduled scan is still running." });
        continue;
      }
      this.running = true;
      try {
        const result = await this.run(slot.type);
        this.lastRun = { type: slot.type, at: new Date(this.now()).toISOString(), result: result ?? null };
        this.lastError = null;
        this.emit("complete", this.lastRun);
      } catch {
        this.lastError = "Scheduled market scan failed; inspect provider status and application logs.";
        this.emit("scan-error", new Error(this.lastError));
      } finally {
        this.running = false;
      }
    }
  }

  getStatus() {
    return {
      enabled: Boolean(this.timer),
      running: this.running,
      lastRun: this.lastRun,
      lastError: this.lastError,
      schedule: "Weekdays hourly at :15 from 10:15-15:15 IST; daily at 15:45 IST. Exchange holidays are not checked.",
    };
  }

  stop() {
    if (this.timer) this.clearIntervalImpl(this.timer);
    this.timer = null;
  }
}

export { dueScanSlots, ScanScheduler };
