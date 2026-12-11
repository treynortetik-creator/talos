/** Create once per consumer grant, alongside its credential store. rotate reads the current
 * refresh token from that store. Callers share the write as well as the network request. */
export function consumerRefresh<T>(rotate: () => Promise<T>, persist: (tokens: T) => Promise<void>): () => Promise<T> {
  let flight: Promise<T> | undefined;
  let rotated: Promise<T> | undefined;
  return () => {
    if (!flight) {
      // If storage fails, retry the write with the rotated credentials. Replaying the old
      // refresh token would revoke this grant.
      rotated ??= Promise.resolve().then(rotate).catch(error => {
        rotated = undefined;
        throw error;
      });
      flight = rotated.then(async tokens => {
        await persist(tokens);
        rotated = undefined;
        return tokens;
      }).finally(() => { flight = undefined; });
    }
    return flight;
  };
}
