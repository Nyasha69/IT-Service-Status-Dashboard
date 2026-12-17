// ==========================================================================
// Bootstrap Admin Template - Modern JavaScript Entry Point
// ES6+ Modules with Bootstrap 5
// ==========================================================================

// Import Bootstrap 5 JavaScript components (only those actively used)
import { Collapse, Dropdown, Modal, Tab, Toast, Tooltip } from 'bootstrap';

// Import our custom modules
import { ThemeManager } from './utils/theme-manager.js';
import { NotificationManager } from './utils/notifications.js';
import { SidebarManager } from './components/sidebar.js';
import { iconManager } from './utils/icon-manager.js';
import {
  initMonitorStore,
  startPolling,
  stopPolling,
  MonitorDashboardManager,
} from './components/monitor.js';

// Import Alpine.js for reactive components
import Alpine from 'alpinejs';

// Import styles (Bootstrap Icons are included in SCSS)
// Inter, self-hosted. Replaces the render-blocking fonts.googleapis.com
// stylesheet that every page used to load: one fewer third-party origin on the
// critical path, no IP leak to a third party on first paint (a GDPR concern for
// EU deployments), and the template renders correctly offline. The variable
// font covers the full 100–900 range in a single file, so the weights the
// template uses (300/400/500/600/700) all come from one request.
import '@fontsource-variable/inter';

import '../styles/scss/main.scss';

// Application Class
class AdminApp {
  constructor() {
    this.components = new Map();
    this.isInitialized = false;
  }

  // Initialize the application
  async init() {
    if (this.isInitialized) return;

    try {
      // Wait for DOM to be ready
      if (document.readyState === 'loading') {
        await new Promise((resolve) => {
          document.addEventListener('DOMContentLoaded', resolve);
        });
      }

      // Initialize core managers
      Alpine.store('theme', { current: 'light' });
      this.themeManager = new ThemeManager(Alpine.store('theme'));
      this.notificationManager = new NotificationManager();
      this.sidebarManager = new SidebarManager();
      this.iconManager = iconManager;

      // Initialize Bootstrap components
      this.initBootstrapComponents();

      // Initialize the global monitor Alpine store (before Alpine.start())
      initMonitorStore();

      // Initialize page-specific components and wait for them to complete
      await this.initPageComponents();

      // Setup global event listeners
      this.setupEventListeners();

      // Localize shortcut hints in search placeholders (⌘K on Mac, Ctrl+K elsewhere)
      this.localizeShortcutHints();

      // Initialize navigation
      this.initNavigation();

      // Initialize tooltips and popovers globally
      this.initTooltipsAndPopovers();

      // Initialize Alpine.js
      this.initAlpine();

      this.isInitialized = true;

      // Deliberately no "loaded successfully" toast here. Every one of the 21
      // pages fired a green success toast on load, which trained the user to
      // dismiss toasts without reading them — so the ones that carry real
      // information (a failed save, a deleted record) got ignored too. A tool
      // should not announce its own boot.
    } catch (error) {
      console.error('❌ Failed to initialize Admin App:', error);
    }
  }

  // Initialize Bootstrap components
  initBootstrapComponents() {
    // Initialize dropdowns
    document.querySelectorAll('[data-bs-toggle="dropdown"]').forEach((element) => {
      new Dropdown(element);
    });

    // Initialize modals
    document.querySelectorAll('.modal').forEach((element) => {
      new Modal(element);
    });

    // Initialize collapse elements (toggle:false — don't auto-open on construction)
    document.querySelectorAll('[data-bs-toggle="collapse"]').forEach((element) => {
      new Collapse(element, { toggle: false });
    });

    // Initialize tabs
    document.querySelectorAll('[data-bs-toggle="tab"]').forEach((element) => {
      new Tab(element);
    });

    // Initialize toasts
    document.querySelectorAll('.toast').forEach((element) => {
      new Toast(element);
    });
  }

  // Initialize tooltips
  initTooltipsAndPopovers() {
    document.querySelectorAll('[data-bs-toggle="tooltip"]').forEach((element) => {
      new Tooltip(element);
    });
  }

  // Initialize page-specific components
  async initPageComponents() {
    const currentPage = document.body.dataset.page;

    switch (currentPage) {
      case 'monitor-overview':
        await this.initMonitorOverviewPage();
        break;
      case 'monitor-sites':
        await this.initMonitorSitesPage();
        break;
      case 'settings':
        await this.initSettingsPage();
        break;
      default:
        console.log('Page-specific components loading complete');
    }
  }

  async initMonitorOverviewPage() {
    try {
      startPolling({ immediate: true });
      this.components.set('monitorDashboard', new MonitorDashboardManager());
    } catch (err) {
      console.error('Failed to load monitor overview:', err);
    }
  }

  async initMonitorSitesPage() {
    try {
      const { initSitesComponent } = await import('./components/sites.js');
      initSitesComponent();
      startPolling({ immediate: true });
    } catch (err) {
      console.error('Failed to load monitor sites page:', err);
    }
  }

  async initSettingsPage() {
    try {
      const { initSettingsComponent } = await import('./components/settings.js');
      initSettingsComponent();
      startPolling({ immediate: true });
    } catch (error) {
      console.error('Failed to load settings page script:', error);
    }
  }

  // Setup global event listeners
  setupEventListeners() {
    // Theme toggle
    document.addEventListener('click', (e) => {
      if (e.target.closest('[data-theme-toggle]')) {
        this.themeManager.toggleTheme();
      }
    });

    // Full screen toggle
    document.addEventListener('click', (e) => {
      const fullscreenButton = e.target.closest('[data-fullscreen-toggle]');
      if (fullscreenButton) {
        e.preventDefault();
        this.toggleFullscreen();
      }
    });

    // Global keyboard shortcuts
    document.addEventListener('keydown', (e) => {
      this.handleKeyboardShortcuts(e);
    });
  }

  // Handle keyboard shortcuts
  handleKeyboardShortcuts(event) {
    // Ctrl/Cmd + K for search. event.code is layout-independent (KeyK regardless
    // of locale or modifier-shifted key value); event.key can vary by layout.
    const isSearchShortcut =
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      (event.code === 'KeyK' || event.key === 'k' || event.key === 'K');

    if (isSearchShortcut) {
      event.preventDefault();
      const searchInput = document.querySelector('[data-search-input]');
      if (searchInput) searchInput.focus();
    }
  }

  // Replace the literal "Ctrl+K" placeholder hint with the platform-correct one.
  // Mac users expect ⌘K, not Ctrl+K — and the keydown handler already accepts both.
  localizeShortcutHints() {
    const isMac = /Mac|iPhone|iPad|iPod/i.test(
      (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || ''
    );
    if (!isMac) return; // Ctrl+K is already correct for Windows/Linux

    document.querySelectorAll('[data-search-input]').forEach((el) => {
      if (el.placeholder && el.placeholder.includes('Ctrl+K')) {
        el.placeholder = el.placeholder.replace('Ctrl+K', '⌘K'); // ⌘K
      }
    });
  }

  // Toggle fullscreen
  async toggleFullscreen() {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch (error) {
      console.error('Fullscreen toggle failed:', error);
    }
  }

  // Get component instance
  getComponent(name) {
    return this.components.get(name);
  }

  // Initialize navigation functionality
  initNavigation() {
    // Highlight the current page link in the sidebar
    const currentPage = window.location.pathname.split('/').pop() || 'index.html';
    document.querySelectorAll('.sidebar-nav .nav-link').forEach((link) => {
      const href = link.getAttribute('href');
      if (href && href.includes(currentPage) && currentPage !== '') {
        link.classList.add('active');
      } else if (currentPage === '' || currentPage === 'index.html') {
        // root → Overview is active
        if (href === './index.html' || href === '/') link.classList.add('active');
      }
    });
  }

  // Initialize Alpine.js
  initAlpine() {
    // Start Alpine.js
    Alpine.start();
    window.Alpine = Alpine;
  }

  // Cleanup method
  destroy() {
    stopPolling();
    this.components.forEach((component) => {
      if (component.destroy) {
        component.destroy();
      }
    });
    this.components.clear();
    this.isInitialized = false;
  }
}

// Create global app instance
const app = new AdminApp();

// Initialize app when module loads
app.init();

// Tear down on page hide so listeners/intervals don't leak across SPA-style nav
window.addEventListener('pagehide', (event) => {
  if (event.persisted) stopPolling();
  else app.destroy();
});
window.addEventListener('pageshow', (event) => {
  if (
    event.persisted &&
    ['monitor-overview', 'monitor-sites', 'settings'].includes(document.body.dataset.page)
  ) {
    startPolling({ immediate: true });
  }
});

// Export for global access
window.AdminApp = app;
window.IconManager = iconManager;

// Export the app instance for module imports
export default app;
