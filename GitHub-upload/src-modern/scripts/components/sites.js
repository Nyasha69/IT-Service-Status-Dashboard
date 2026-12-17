// ==========================================================================
// Sites Manager — Alpine data for the manage-sites page
// ==========================================================================

import Alpine from 'alpinejs';
import { DEFAULT_SITES, resolveCatalogueSite } from '../config/services.js';

export function initSitesComponent() {
  Alpine.data('sitesManager', () => ({
    newName: '',
    newCategory: 'Custom',
    newUrl: '',
    newStatusPage: '',
    formError: '',
    confirmDeleteId: null,

    get sites() {
      return Alpine.store('monitor').sites;
    },

    addSite() {
      this.formError = '';
      if (!this.newName.trim()) {
        this.formError = 'Service name is required.';
        return;
      }
      if (!this.newUrl.trim()) {
        this.formError = 'Status or Probe URL is required.';
        return;
      }

      let catalogueSite;
      let url = this.newUrl.trim();
      if (!/^https?:\/\//i.test(url)) url = 'https://' + url;

      try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port)
          throw new Error('Invalid URL');
        url = parsed.href;
        if (!DEFAULT_SITES.some((site) => site.url === url)) {
          this.formError = 'New provider endpoints require a reviewed catalogue entry.';
          return;
        }
        catalogueSite = resolveCatalogueSite(this.newName, url);
        if (!catalogueSite) {
          this.formError =
            'Use the exact catalogue service name for this shared or product-specific endpoint.';
          return;
        }
        const statusPage = new URL(this.newStatusPage.trim() || url);
        if (
          statusPage.protocol !== 'https:' ||
          statusPage.username ||
          statusPage.password ||
          statusPage.port
        )
          throw new Error('Invalid status page');
      } catch {
        this.formError = 'Please enter a valid URL.';
        return;
      }

      const added = Alpine.store('monitor').addSite({
        ...catalogueSite,
        category: this.newCategory.trim() || catalogueSite.category,
        statusPage: new URL(this.newStatusPage.trim() || catalogueSite.statusPage).href,
      });

      if (!added) {
        this.formError = 'This site is already in your monitor list.';
        return;
      }

      this.newName = '';
      this.newCategory = 'Custom';
      this.newUrl = '';
      this.newStatusPage = '';
      window.AdminApp?.notificationManager?.success('Service added. Status check started.');
    },

    confirmDelete(id) {
      this.confirmDeleteId = id;
    },

    deleteSite() {
      if (this.confirmDeleteId) {
        Alpine.store('monitor').removeSite(this.confirmDeleteId);
        this.confirmDeleteId = null;
        window.AdminApp?.notificationManager?.info('Site removed from monitor.');
      }
    },

    restoreDefaults() {
      Alpine.store('monitor').resetDefaultSites();
      window.AdminApp?.notificationManager?.success(
        `Restored ${DEFAULT_SITES.length} default monitored platforms.`
      );
    },
  }));
}
