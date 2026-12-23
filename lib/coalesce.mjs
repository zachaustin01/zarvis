/**
 * `run` one at a time. A call while a run is under way may want to see a change made after that run started, so it
 * waits for one more run, which everyone waiting shares. Never two at once, never more than one queued.
 */
export function coalesce(run) {
  let running = null
  let queued = null
  const call = () => {
    if (!running) return (running = Promise.resolve().then(run).finally(() => (running = null)))
    const again = () => {
      queued = null
      return call()
    }
    return (queued ||= running.then(again, again))
  }
  return call
}
