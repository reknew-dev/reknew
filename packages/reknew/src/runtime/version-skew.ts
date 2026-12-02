let reloadRequired = false;
let clientBuildId: string | undefined;

export function setReloadRequired(flag: boolean): void {
  reloadRequired = flag;
}

export function isReloadRequired(): boolean {
  return reloadRequired;
}

export function setClientBuildId(buildId: string | undefined): void {
  clientBuildId = buildId;
}

export function getClientBuildId(): string | undefined {
  if (clientBuildId !== undefined) {
    return clientBuildId;
  }
  if (typeof window !== 'undefined') {
    const winBuildId = (window as { __REKNEW_BUILD_ID__?: string }).__REKNEW_BUILD_ID__;
    if (typeof winBuildId === 'string' && winBuildId.length > 0) {
      return winBuildId;
    }
  }
  return undefined;
}

export function checkReloadRequiredHeader(headers: Headers): void {
  if (headers.get('x-reload-required') === 'true') {
    reloadRequired = true;
  }
}
