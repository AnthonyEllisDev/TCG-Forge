/*
 * Backend client.
 *
 * The app is designed to work in two modes:
 *   1. served by launch.py  -> full read/write access to the workspace folder
 *   2. opened as a file://  -> everything still runs, but saving falls back to
 *      browser downloads and the asset library stays empty until files are
 *      imported manually. `api.online` tells the UI which mode it is in.
 */

import { bus, EVT } from '../util/bus.js';

class ForgeAPI {
  constructor() {
    this.online = false;
    this.info = null;
    this.base = '';
  }

  async request(path, options = {}) {
    const res = await fetch(this.base + path, {
      headers: { 'Content-Type': 'application/json' },
      ...options,
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      throw new Error(`Bad response from ${path} (${res.status})`);
    }
    if (!res.ok || data.ok === false) {
      // The status goes with it: "not found" is an answer, not a failure.
      throw Object.assign(new Error(data?.error || `Request failed: ${path} (${res.status})`), { status: res.status });
    }
    return data;
  }

  post(path, body) {
    return this.request(path, { method: 'POST', body: JSON.stringify(body) });
  }

  /** Probe the backend once at startup. Never throws. */
  async connect() {
    try {
      const data = await this.request('/api/status');
      this.online = true;
      this.info = data;
    } catch {
      this.online = false;
      this.info = null;
    }
    bus.emit(EVT.STATUS, { online: this.online, info: this.info });
    return this.online;
  }

  async listAssets() {
    if (!this.online) return {};
    const data = await this.request('/api/assets');
    return data.assets || {};
  }

  async listTemplates() {
    if (!this.online) return [];
    const data = await this.request('/api/templates');
    return data.templates || [];
  }

  async listProjects() {
    if (!this.online) return [];
    const data = await this.request('/api/projects');
    return data.projects || [];
  }

  /** The files and folders in one workspace folder. */
  async listFolder(path) {
    const data = await this.request(`/api/list?path=${encodeURIComponent(path || '.')}`);
    return data.entries || [];
  }

  async readJSON(path) {
    const data = await this.request(`/api/read?path=${encodeURIComponent(path)}`);
    return JSON.parse(data.content);
  }

  writeJSON(path, value, { backup = false } = {}) {
    return this.post('/api/write', {
      path,
      content: JSON.stringify(value, null, 2),
      backup,
    });
  }

  /** Write any text file in the workspace, e.g. a CSV. */
  writeText(path, content, { backup = false } = {}) {
    return this.post('/api/write', { path, content, backup });
  }

  uploadAsset({ category, filename, dataURL, group }) {
    return this.post('/api/upload', { category, filename, data: dataURL, group });
  }

  exportImage({ filename, dataURL, folder = '', overwrite = false }) {
    return this.post('/api/export', { filename, data: dataURL, folder, overwrite });
  }

  trash(path) {
    return this.post('/api/trash', { path });
  }

  /** Absolute URL for a workspace-relative asset path. */
  fileURL(path) {
    if (!path) return '';
    if (/^(data:|blob:|https?:|file:)/i.test(path)) return path;
    // A file dropped into the workspace by hand keeps its own name, and a
    // `#` or `?` in it would otherwise end the path early.
    const segments = String(path).replace(/^\/+/, '').split('/');
    return `/files/${segments.map(encodeURIComponent).join('/')}`;
  }

  get workspacePath() {
    return this.info?.workspace || '';
  }
}

export const api = new ForgeAPI();
