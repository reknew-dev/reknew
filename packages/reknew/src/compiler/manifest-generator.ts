export interface RouteRecord {
  id: string;
  path: string;
  pageFile: string;
  layoutFiles: string[];
  loadingFile?: string;
  errorFile?: string;
  notFoundFile?: string;
  paramNames: string[];
  isCatchAll?: boolean;
}

/**
 * Scans exclusively the app/ directory to construct the route tree.
 */
export function scanRouteTree(_appDir: string, _projectRoot: string): RouteRecord[] {
  return [];
}
