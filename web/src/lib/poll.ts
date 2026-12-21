export function pollStatus<S, R>(api: { status(): Promise<S>; remote(): Promise<R> }, applyRemote: (r: R) => void) {
  void api.remote().then(applyRemote);
  return api.status();
}

export function httpsAddress(value?: string | null) {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === "https:" ? url.href : null;
}
