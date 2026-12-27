/* Clock rules, kept free of the page so they can be tested. Times are "HH:MM". */
(function (root) {
  'use strict';

  const toMinutes = (hhmm) => {
    const [h, m] = hhmm.split(':').map(Number);
    return h * 60 + m;
  };

  /** True inside [start, end). A window such as 22:00-06:00 crosses midnight. */
  function inWindow(now, start, end) {
    const t = now.getHours() * 60 + now.getMinutes();
    const a = toMinutes(start);
    const b = toMinutes(end);
    if (a === b) return true;
    return a < b ? t >= a && t < b : t >= a || t < b;
  }

  /** The most recent moment, at or before now, when the clock read hhmm. */
  function lastOccurrence(now, hhmm) {
    const mins = toMinutes(hhmm);
    const at = (dayOffset) => new Date(
      now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, Math.floor(mins / 60), mins % 60
    ).getTime();
    return at(0) <= now.getTime() ? at(0) : at(-1);
  }

  /**
   * Should the backup alarm ring now? It rings once per occurrence, only for times
   * reached after `armedAt`, and up to 10 minutes late if the page was frozen.
   */
  function backupDue(now, hhmm, armedAt, lastRung) {
    const due = lastOccurrence(now, hhmm);
    return due > armedAt && due !== lastRung && now.getTime() - due < 10 * 60000 ? due : null;
  }

  root.Schedule = { inWindow, lastOccurrence, backupDue };
})(globalThis);
