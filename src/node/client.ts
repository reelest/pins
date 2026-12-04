export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export class Client {
  constructor(private readonly base: string) {}

  /** Returns undefined for 204. Throws ApiError on any non-2xx status. */
  async request<T>(method: string, path: string, auth: string | undefined, body?: unknown): Promise<T | undefined> {
    const res = await fetch(this.base.replace(/\/$/, '') + path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(auth ? { authorization: `Bearer ${auth}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 204) return undefined;
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) throw new ApiError(res.status, data?.error ?? res.statusText);
    return data as T;
  }
}
