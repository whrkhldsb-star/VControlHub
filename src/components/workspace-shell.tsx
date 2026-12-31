import type { ComponentProps, ReactNode } from "react";

import { SessionGateProvider } from "@/lib/auth/session-context";
import type { SessionGate } from "@/lib/auth/session-gate";
import type { Permission } from "@/lib/auth/rbac";
import { AppSidebar } from "./app-sidebar";
import { AppTopbar } from "./app-topbar";
import { CustomerScopeGuard } from "./customer-scope-guard";
import { GlobalSearch } from "./global-search";
import { KeyboardShortcuts } from "./keyboard-shortcuts";
import { MobileNav } from "./mobile-nav";
import { NavigationVisibilityProvider } from "./navigation-visibility";
import { SkipLink } from "./skip-link";
import { SshTerminalProvider } from "./ssh-terminal-context";
import { QuickShareProvider } from "./storage/quick-share-provider";
import { StorageUploadProvider, StorageUploadStatus } from "./storage/storage-upload-provider";
import { UrgentAnnouncements } from "./announcements/urgent-announcements";

type WorkspaceProps = {
  userId: string;
  username: string;
  gate: SessionGate;
  appName: string;
  quickServices: ComponentProps<typeof AppSidebar>["quickServices"];
  declaredPermissionsByHref: Record<string, readonly Permission[]>;
  hiddenPages?: readonly string[];
  children: ReactNode;
};

export default function WorkspaceShell({
  userId, username, gate, appName, quickServices, declaredPermissionsByHref, hiddenPages, children,
}: WorkspaceProps) {
  // Keep uploads and terminal tabs across page navigation, but release both when the account or customer changes.
  const scope = `${userId}:${gate.currentTeamId ?? "personal"}`;
  return (
    <StorageUploadProvider key={scope} scope={scope} identity={{ expectedUserId: userId, expectedTeamId: gate.currentTeamId ?? null }}>
      <SshTerminalProvider>
        <SkipLink />
        <SessionGateProvider value={gate}>
          <NavigationVisibilityProvider hiddenPages={hiddenPages}>
            <div data-app-shell className="flex min-h-dvh min-w-0">
              <AppSidebar username={username} appName={appName} quickServices={quickServices} declaredPermissionsByHref={declaredPermissionsByHref} />
              <div className="flex min-w-0 flex-1 flex-col">
                <AppTopbar appName={appName} />
                <main id="main-content" tabIndex={-1} className="min-w-0 flex-1 overflow-x-clip pb-[calc(4.25rem+env(safe-area-inset-bottom))] outline-none lg:pb-0">
                  <UrgentAnnouncements userId={userId} />
                  <StorageUploadStatus />
                  <QuickShareProvider userId={userId} teamId={gate.currentTeamId ?? null}>
                    {children}
                  </QuickShareProvider>
                </main>
              </div>
            </div>
            <CustomerScopeGuard userId={userId} teamId={gate.currentTeamId ?? null} />
            <MobileNav declaredPermissionsByHref={declaredPermissionsByHref} />
            <GlobalSearch declaredPermissionsByHref={declaredPermissionsByHref} />
            <KeyboardShortcuts declaredPermissionsByHref={declaredPermissionsByHref} />
          </NavigationVisibilityProvider>
        </SessionGateProvider>
      </SshTerminalProvider>
    </StorageUploadProvider>
  );
}
