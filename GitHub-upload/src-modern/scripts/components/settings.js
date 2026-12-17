// ==========================================================================
// Settings Component — Uptime Monitor preferences & backup
// ==========================================================================

import Alpine from 'alpinejs';
import { DEFAULT_POLL_MS, normalizePollInterval } from '../config/polling.js';
import { DEFAULT_SITES } from '../config/services.js';
import { loadMonitorSettings, saveMonitorSettings, startPolling } from './monitor.js';

export function initSettingsComponent() {
  Alpine.data('settingsComponent', () => ({
    settings: {
      pollIntervalMs: DEFAULT_POLL_MS,
      showIncidentBanner: true,
    },

    init() {
      const saved = loadMonitorSettings();
      this.settings = {
        pollIntervalMs: saved.pollIntervalMs ?? DEFAULT_POLL_MS,
        showIncidentBanner: saved.showIncidentBanner !== false,
      };
    },

    applyTheme(theme) {
      window.AdminApp.themeManager.setTheme(theme);
    },

    saveSettings() {
      const saved = saveMonitorSettings({
        pollIntervalMs: normalizePollInterval(this.settings.pollIntervalMs),
        showIncidentBanner: Boolean(this.settings.showIncidentBanner),
      });

      const store = Alpine.store('monitor');
      if (store) {
        store.settings = {
          pollIntervalMs: normalizePollInterval(this.settings.pollIntervalMs),
          showIncidentBanner: Boolean(this.settings.showIncidentBanner),
        };
      }
      startPolling();
      if (saved) window.AdminApp?.notificationManager?.success('Monitor settings saved.');
      else
        window.AdminApp?.notificationManager?.warning(
          'Settings applied for this session; browser storage is unavailable.'
        );
    },

    resetSettings() {
      this.settings = {
        pollIntervalMs: DEFAULT_POLL_MS,
        showIncidentBanner: true,
      };
      window.AdminApp.themeManager.setTheme('light');
      this.saveSettings();
    },

    clearChecks() {
      Alpine.store('monitor')?.clearHistory();
      window.AdminApp?.notificationManager?.info('Check history cleared and fresh poll started.');
    },

    restoreDefaultSites() {
      Alpine.store('monitor')?.resetDefaultSites();
      window.AdminApp?.notificationManager?.success(
        `Restored ${DEFAULT_SITES.length} default monitored platforms.`
      );
    },

    exportConfig() {
      const store = Alpine.store('monitor');
      const payload = {
        exportedAt: new Date().toISOString(),
        settings: store?.settings || loadMonitorSettings(),
        sites: store?._exportableSites() || [],
        checks: store?.checks || {},
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `uptime-monitor-config-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      window.AdminApp?.notificationManager?.success('Exported monitor configuration.');
    },
  }));
}
