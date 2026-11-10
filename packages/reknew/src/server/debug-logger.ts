import type {
  DebugActionLogEvent,
  DebugLoaderLogEntry,
  DebugLogEvent,
  DebugLogger,
  DebugSsrLogEvent,
  ReknewDebugOptions,
} from '../types';

function formatArgs(name: string, args?: Record<string, unknown>): string {
  if (!args || Object.keys(args).length === 0) {
    return `${name}()`;
  }
  return `${name}(${JSON.stringify(args)})`;
}

function formatLoaderLine(loader: DebugLoaderLogEntry): string {
  const nameWithArgs = formatArgs(loader.name, loader.args);
  const duration = (loader.durationMs ?? 0).toFixed(1);
  const parts: string[] = [`[${loader.scope}] ${nameWithArgs} | ${loader.status} (${duration}ms)`];

  if (loader.ttlSeconds !== undefined) {
    parts.push(`ttl: ${loader.ttlSeconds}s`);
  }
  if (loader.tags && loader.tags.length > 0) {
    parts.push(`tags: [${loader.tags.join(', ')}]`);
  }

  return parts.join(' | ');
}

function formatLoadersTree(loaders: DebugLoaderLogEntry[], baseIndent = '  '): string[] {
  if (loaders.length === 0) {
    return [];
  }
  const lines: string[] = [`${baseIndent}└─ loaders :`];
  const loaderIndent = `${baseIndent}   `;
  for (let i = 0; i < loaders.length; i++) {
    const isLast = i === loaders.length - 1;
    const connector = isLast ? '└─' : '├─';
    const loader = loaders[i];
    if (loader) {
      lines.push(`${loaderIndent}${connector} ${formatLoaderLine(loader)}`);
    }
  }
  return lines;
}

function formatSsrLog(event: DebugSsrLogEvent): string {
  const lines: string[] = [];
  if (event.mode === 'STATIC') {
    const duration = (event.durationMs ?? 0).toFixed(1);
    const parts = [`[SSR:STATIC] ${event.path} | ${event.status ?? 'MISS'} (${duration}ms)`];
    if (event.ttlSeconds !== undefined) {
      parts.push(`ttl: ${event.ttlSeconds}s`);
    }
    lines.push(parts.join(' | '));
  } else if (event.mode === 'HYBRID') {
    const shellDuration = (event.shellDurationMs ?? 0).toFixed(1);
    const totalDuration = (event.totalDurationMs ?? 0).toFixed(1);
    const parts = [
      `[SSR:HYBRID] ${event.path} | shell: ${event.shellStatus ?? 'MISS'} (${shellDuration}ms) | total: ${totalDuration}ms`,
    ];
    if (event.ttlSeconds !== undefined) {
      parts.push(`ttl: ${event.ttlSeconds}s`);
    }
    lines.push(parts.join(' | '));
  } else {
    const duration = (event.durationMs ?? 0).toFixed(1);
    lines.push(`[SSR:DYNAMIC] ${event.path} | (${duration}ms)`);
  }

  if (event.loaders && event.loaders.length > 0) {
    lines.push(...formatLoadersTree(event.loaders));
  }

  return lines.join('\n');
}

function formatActionLog(event: DebugActionLogEvent): string {
  const duration = event.durationMs.toFixed(1);
  const nameWithArgs = formatArgs(event.name, event.args);
  const header = `[Action] ${nameWithArgs} | (${duration}ms)`;
  const lines: string[] = [header];

  const hasInvalidate = Boolean(event.invalidate && event.invalidate.length > 0);
  const hasLoaders = Boolean(event.loaders && event.loaders.length > 0);

  if (hasInvalidate && hasLoaders) {
    const tags = event.invalidate ? event.invalidate.join(', ') : '';
    lines.push(`  ├─ invalidate : [${tags}]`);
    lines.push('  └─ loaders    :');
    const loaders = event.loaders;
    if (loaders) {
      for (let i = 0; i < loaders.length; i++) {
        const isLast = i === loaders.length - 1;
        const connector = isLast ? '└─' : '├─';
        const loader = loaders[i];
        if (loader) {
          lines.push(`     ${connector} ${formatLoaderLine(loader)}`);
        }
      }
    }
  } else if (hasInvalidate) {
    const tags = event.invalidate ? event.invalidate.join(', ') : '';
    lines.push(`  └─ invalidate : [${tags}]`);
  } else if (hasLoaders && event.loaders) {
    lines.push(...formatLoadersTree(event.loaders));
  }

  return lines.join('\n');
}

/**
 * Formats a debug log event into a clean hierarchical text representation.
 */
export function formatDebugLog(event: DebugLogEvent): string {
  if (event.kind === 'ssr') {
    return formatSsrLog(event);
  }
  return formatActionLog(event);
}

export interface DebugLoggerOptions {
  debug?: boolean | ReknewDebugOptions;
  print?: (message: string) => void;
}

/**
 * Creates a debug logger instance that formats and prints events based on configuration.
 */
export function createDebugLogger(options?: DebugLoggerOptions): DebugLogger {
  const debugOpt = options?.debug ?? true;
  const print = options?.print ?? ((msg: string) => console.log(msg));

  function isEnabled(area: keyof ReknewDebugOptions): boolean {
    if (debugOpt === false) {
      return false;
    }
    if (debugOpt === true) {
      return true;
    }
    return debugOpt[area] ?? true;
  }

  function log(event: DebugLogEvent): void {
    const area: keyof ReknewDebugOptions = event.kind === 'ssr' ? 'ssr' : 'action';
    if (!isEnabled(area)) {
      return;
    }
    print(formatDebugLog(event));
  }

  return {
    log,
    format: formatDebugLog,
    isEnabled,
  };
}
