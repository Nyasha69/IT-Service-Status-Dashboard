import { readStorage, writeStorage } from '../config/storage.js';

export class ThemeManager {
  constructor(state) {
    this.state = state;
    this.media = window.matchMedia('(prefers-color-scheme: dark)');
    this.preference = readStorage('theme');
    this.setTheme(this.preference || (this.media.matches ? 'dark' : 'light'), false);
    this.media.addEventListener('change', (event) => {
      if (!this.preference) this.setTheme(event.matches ? 'dark' : 'light', false);
    });
  }

  setTheme(theme, persist = true) {
    theme = theme === 'dark' ? 'dark' : 'light';
    this.state.current = theme;
    document.documentElement.setAttribute('data-bs-theme', theme);
    if (persist) {
      this.preference = theme;
      writeStorage('theme', theme);
    }
    document
      .querySelectorAll('.theme-icon-light')
      .forEach((icon) => icon.classList.toggle('d-none', theme === 'dark'));
    document
      .querySelectorAll('.theme-icon-dark')
      .forEach((icon) => icon.classList.toggle('d-none', theme !== 'dark'));
  }

  toggleTheme() {
    this.setTheme(this.state.current === 'light' ? 'dark' : 'light');
  }
  getCurrentTheme() {
    return this.state.current;
  }
}
