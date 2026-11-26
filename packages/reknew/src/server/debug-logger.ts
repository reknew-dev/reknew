import type {
  DebugActionLogEvent,
  DebugClientLogEvent,
  DebugLoaderLogEntry,
  DebugLogEvent,
  DebugLogger,
  DebugSsrLogEvent,
  ReknewDebugOptions,
} from '../types';

function formatArgs(name: string, args?: unknown): string {
  if (args === undefined) {
    return `${name}()`;
  }
  if (
    typeof args === 'object' &&
    args !== null &&
    !Array.isArray(args) &&
    Object.keys(args).length === 0
  ) {
    return `${name}()`;
  }
  try {
    return `${name}(${JSON.stringify(args)})`;
  } catch {
    return `${name}([unserializable])`;
  }
}

function formatLoaderLine(loader: DebugLoaderLogEntry): string {
  const nameWithArgs = formatArgs(loader.name, loader.args);
  const statusPart =
    loader.durationMs !== undefined
      ? `${loader.status} (${loader.durationMs.toFixed(1)}ms)`
      : loader.status;
  const parts: string[] = [`[${loader.scope}] ${nameWithArgs} | ${statusPart}`];

  if (loader.ttlSeconds !== undefined) {
    parts.push(`ttl: ${loader.ttlSeconds}s`);
  }
  if (loader.tags && loader.tags.length > 0) {
    parts.push(`tags: [${loader.tags.join(', ')}]`);
  }
  if (loader.waterfall === 'unhoisted' || loader.waterfall === true) {
    parts.push('[waterfall: unhoisted]');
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

function formatClientLog(event: DebugClientLogEvent): string {
  const duration = event.durationMs !== undefined ? ` | (${event.durationMs.toFixed(1)}ms)` : '';
  const typeLabel =
    event.type === 'Prefetch' && event.trigger ? `${event.type}:${event.trigger}` : event.type;
  const header = `[${typeLabel}] ${event.path}${duration}`;
  const lines: string[] = [header];

  const chunks = event.chunks;
  const loaders = event.loaders;
  const hasChunks = Boolean(chunks && chunks.length > 0);
  const hasLoaders = Boolean(loaders && loaders.length > 0);

  if (hasChunks && hasLoaders && chunks && loaders) {
    lines.push('  ├─ chunks  :');
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      const connector = isLast ? '└─' : '├─';
      const chunk = chunks[i];
      if (chunk) {
        lines.push(
          `  │  ${connector} ${chunk.status} : ${chunk.names.join(', ')} (${(chunk.durationMs ?? 0).toFixed(1)}ms)`,
        );
      }
    }
    lines.push(...formatLoadersTree(loaders, '  '));
  } else if (hasChunks && chunks) {
    lines.push('  └─ chunks  :');
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      const connector = isLast ? '└─' : '├─';
      const chunk = chunks[i];
      if (chunk) {
        lines.push(
          `     ${connector} ${chunk.status} : ${chunk.names.join(', ')} (${(chunk.durationMs ?? 0).toFixed(1)}ms)`,
        );
      }
    }
  } else if (hasLoaders && loaders) {
    lines.push(...formatLoadersTree(loaders, '  '));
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
  if (event.kind === 'client') {
    return formatClientLog(event);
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
    const area: keyof ReknewDebugOptions =
      event.kind === 'ssr'
        ? 'ssr'
        : event.kind === 'action'
          ? 'action'
          : (event.type.toLowerCase() as keyof ReknewDebugOptions);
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
