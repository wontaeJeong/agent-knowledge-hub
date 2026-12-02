import { install, type Config, type Clock } from "@sinonjs/fake-timers";

let clock: Clock | undefined;

export function useFakeTimers(options: Config = {}) {
  useRealTimers();
  clock = install({
    now: Date.now(),
    // Promise continuations and React's task scheduler use real microtasks.
    toFake: [
      "Date",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
    ],
    ...options,
  });
}
export function useRealTimers() {
  clock?.uninstall();
  clock = undefined;
}
function activeClock() {
  if (!clock) throw Error("Fake timers have not been installed");
  return clock;
}
export function advanceTimersByTime(ms: number) {
  activeClock().tick(ms);
}
export async function advanceTimersByTimeAsync(ms: number) {
  await activeClock().tickAsync(ms);
}
export function setSystemTime(now: Date | number) {
  activeClock().setSystemTime(now);
}
