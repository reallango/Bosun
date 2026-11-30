'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { Dashboard } from '@/types/dashboard';
import { Plus, TriangleAlert, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';
import { LoadingSpinner } from '@/components/shared/LoadingSpinner';
import { ErrorState } from '@/components/shared/ErrorState';
import { useDashboard } from '@/hooks/useDashboard';
import { DashboardGrid } from './DashboardGrid';
import { DashboardToolbar } from './DashboardToolbar';
import { LayoutEditBar } from './LayoutEditBar';
import { AddWidgetModal } from './AddWidgetModal';
import { DashboardNameDialog } from './DashboardNameDialog';
import { DeleteConfirmDialog } from '@/components/dialogs/DeleteConfirmDialog';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { notifyDashboardsChanged } from '@/lib/dashboards/events';
import { useAuth } from '@/hooks/useAuth';

interface DashboardViewProps {
  dashboardId: string;
  name: string;
  type: 'home' | 'server' | 'custom';
  serverId?: string;
  serverName?: string;
  /** Called whenever the dashboard record is (re)loaded. */
  onDashboardLoaded?: (dashboard: Dashboard | null) => void;
}

/** Toolbar + responsive grid + add-widget dialog for one dashboard. */
export function DashboardView({ dashboardId, name, type, serverId, serverName, onDashboardLoaded }: DashboardViewProps) {
  const { dashboard, widgets, isLoading, error, layoutError, clearLayoutError, addWidget, updateLayout, applyLayoutMode, refresh } = useDashboard(dashboardId);
  const [modal, setModal] = useState(false);
  const [editing, setEditing] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const router = useRouter();
  const { toast } = useToast();
  const { can } = useAuth();
  // Adding widgets and editing the layout: Read + actions or higher.
  const canEdit = can('dashboards.edit');

  useEffect(() => {
    if (!isLoading) onDashboardLoaded?.(dashboard);
  }, [dashboard, isLoading, onDashboardLoaded]);

  const handleAdd = async (widgetType: string, targetServer: string, gridW?: number, gridH?: number) => {
    try {
      await addWidget(widgetType, targetServer, gridW, gridH);
      toast('Widget added', { variant: 'success' });
    } catch (err) {
      toast('Could not add widget', { variant: 'error', description: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleDelete = async () => {
    try {
      const res = await fetchWithAuth(`/api/dashboards/${dashboardId}`, { method: 'DELETE' });
      if (!res.ok) {
        const json = await res.json().catch(() => null);
        throw new Error(json?.error?.message || `HTTP ${res.status}`);
      }
      notifyDashboardsChanged();
      toast('Dashboard deleted', { variant: 'success' });
      router.push('/');
    } catch (err) {
      toast('Could not delete dashboard', { variant: 'error', description: err instanceof Error ? err.message : String(err) });
    }
  };

  if (isLoading) return <LoadingSpinner />;
  if (error) return <ErrorState message={error} onRetry={refresh} />;

  return (
    <>
      <DashboardToolbar
        name={name}
        serverName={serverName}
        type={type}
        serverId={serverId}
        widgetCount={widgets.length}
        onAddWidget={canEdit ? () => setModal(true) : undefined}
        editing={editing}
        onToggleEdit={canEdit && widgets.length > 0 ?() => setEditing(e => !e) : undefined}
        onRename={canEdit && type === 'custom' ? () => setRenaming(true) : undefined}
        onDelete={canEdit && type === 'custom' ? () => setDeleting(true) : undefined}
      />
      {layoutError && (
        <div role="alert" className="mb-3 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 break-words">Layout not saved: {layoutError}</span>
          <button type="button" onClick={clearLayoutError} aria-label="Dismiss" className="rounded p-0.5 hover:bg-destructive/10">
            <X className="size-4" />
          </button>
        </div>
      )}
      <DashboardGrid
        editBar={(bp, currentLayout) => (
          <LayoutEditBar
            breakpoint={bp}
            widgets={widgets}
            currentLayout={currentLayout}
            onReset={() => { void applyLayoutMode(bp, 'reset'); }}
            onUseEverywhere={layout => { void applyLayoutMode(bp, 'everywhere', layout); }}
          />
        )}
        dashboardId={dashboardId}
        widgets={widgets}
        showServer={type !== 'server'}
        onLayoutChange={updateLayout}
        editable={editing && canEdit}
        onWidgetRemoved={refresh}
        onRefresh={refresh}
        emptyAction={canEdit ? (
          <Button onClick={() => setModal(true)}>
            <Plus />
            Add widget
          </Button>
        ) : undefined}
      />
      <AddWidgetModal isOpen={modal} onClose={() => setModal(false)} dashboardId={dashboardId} serverId={serverId} onAdd={handleAdd} />
      {type === 'custom' && (
        <>
          <DashboardNameDialog open={renaming} onOpenChange={setRenaming} dashboard={{ id: dashboardId, name }} onSaved={() => refresh()} />
          <DeleteConfirmDialog
            title="Delete dashboard?"
            confirmLabel="Delete"
            widgetTitle={name}
            open={deleting}
            onOpenChange={setDeleting}
            onConfirm={handleDelete}
          />
        </>
      )}
    </>
  );
}
