// src/components/widgets/WidgetError.tsx
'use client';

import { useWidgetSize } from '@/components/dashboard/widget-size';
import { CircleHelp, KeyRound, Lock, RefreshCw, TriangleAlert, WifiOff, type LucideIcon } from 'lucide-react';

interface WidgetErrorProps {
    error: string;
    onRetry?: () => void;
    serverId?: string;
}

function getErrorDisplay(error: string): { icon: LucideIcon; title: string; description: string; actionHint?: string } {
    const lowerError = error.toLowerCase();

    // A package the cluster already upgraded, on a node that is still on an older Bosun (see lib/widgets/cluster-level.ts).
    if (lowerError.includes('needs a newer bosun on this node')) {
        return {
            icon: TriangleAlert,
            title: 'Needs a newer Bosun',
            description: error,
            actionHint: 'Finish updating the cluster',
        };
    }

    if (lowerError.includes('no ssh key') || lowerError.includes('key not found')) {
        return {
            icon: KeyRound,
            title: 'SSH Key Required',
            description: 'This server needs an SSH key configured to collect data.',
            actionHint: 'Configure in Settings > Servers',
        };
    }

    if (lowerError.includes('server not found')) {
        return {
            icon: CircleHelp,
            title: 'Server Not Found',
            description: 'The server associated with this widget no longer exists.',
        };
    }

    if (lowerError.includes('connection refused') ||
        lowerError.includes('econnrefused') ||
        lowerError.includes('timeout') ||
        lowerError.includes('etimedout') ||
        lowerError.includes('ehostunreach')) {
        return {
            icon: WifiOff,
            title: 'Server Unreachable',
            description: 'Cannot connect to this server. It may be offline.',
        };
    }

    if (lowerError.includes('authentication') ||
        lowerError.includes('permission denied') ||
        lowerError.includes('auth fail')) {
        return {
            icon: Lock,
            title: 'Authentication Failed',
            description: 'SSH credentials were rejected by the server.',
            actionHint: 'Check SSH key and username in Settings',
        };
    }

    return {
        icon: TriangleAlert,
        title: 'Data Unavailable',
        description: error.length > 120 ? error.substring(0, 120) + '…' : error,
    };
}

export function WidgetError({ error, onRetry }: WidgetErrorProps) {
    const display = getErrorDisplay(error);
    const Icon = display.icon;
    // Under about 90px of body height the icon, title and button no longer fit in a column: drop the icon and the
    // description and put the title and the button side by side so none of them is cut off.
    const heightSize = useWidgetSize().heightSize;
    const compact = heightSize === 'xs';
    // Up to about 150px the description would be cut mid-line: leave it out and keep the icon, title and button.
    const showText = heightSize !== 'sm';

    if (compact) {
        return (
            <div role="alert" title={error} className="flex h-full items-center justify-center gap-2 overflow-hidden px-2 text-center">
                <div className="min-w-0 truncate text-sm font-medium">{display.title}</div>
                {onRetry && (
                    <button
                        type="button"
                        onClick={onRetry}
                        className="inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-xs transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                        <RefreshCw className="size-3" aria-hidden />
                        Retry
                    </button>
                )}
            </div>
        );
    }

    return (
        <div role="alert" className="flex h-full min-h-16 flex-col items-center justify-center gap-1 overflow-hidden p-2 text-center">
            <Icon className="mb-1 size-6 shrink-0 text-muted-foreground @[12rem]:size-7" aria-hidden />
            <div className="shrink-0 text-sm font-medium">{display.title}</div>
            {showText && (
                <div className="hidden min-h-0 max-w-xs shrink overflow-hidden break-words text-xs text-muted-foreground @[10rem]:block" title={error}>
                    {display.description}
                </div>
            )}
            {showText && display.actionHint && <div className="hidden min-h-0 shrink overflow-hidden text-xs text-primary @[12rem]:block">{display.actionHint}</div>}
            {onRetry && (
                <button
                    type="button"
                    onClick={onRetry}
                    className="mt-1 inline-flex shrink-0 items-center gap-1 rounded-md border px-2.5 py-1 text-xs transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                    <RefreshCw className="size-3" aria-hidden />
                    Retry
                </button>
            )}
        </div>
    );
}
