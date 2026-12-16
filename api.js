'use strict';

const fs = require('fs');
const fsPromises = fs.promises;
const path = require('path');

const MAX_BACKUPS = 2;

/**
 * Resolves the writable userdata directory (preferring /userdata on Homey runtime)
 * and ensures it exists.
 *
 * @private
 * @param {Object} homey - Homey app context.
 * @returns {string} Absolute path to userdata directory.
 * @example
 * const dir = _resolveUserdataDir(homey);
 */
function _resolveUserdataDir(homey) {
  let targetDir = '/userdata';
  if (!fs.existsSync('/userdata')) {
    if (homey && homey.app && typeof homey.app.getLogManager === 'function') {
      const logManager = homey.app.getLogManager();
      if (logManager && typeof logManager.getLogDirectory === 'function') {
        targetDir = logManager.getLogDirectory();
      }
    } else if (homey && homey.dir) {
      targetDir = path.join(homey.dir, 'userdata');
    } else {
      targetDir = path.join(process.cwd(), 'userdata');
    }
  }

  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }
  return targetDir;
}

/**
 * Resolves the filename for a diagnostic log rotation index.
 *
 * @private
 * @param {number} index - Rotation index (0 for active log, 1..n for backups).
 * @returns {string} Log filename.
 * @example
 * const name = _getLogFileName(0);
 */
function _getLogFileName(index) {
  return index === 0 ? 'app_debug.log' : `app_debug_${index}.log`;
}

/**
 * Formats a byte count into a human-readable string.
 *
 * @private
 * @param {number} bytes - Size in bytes.
 * @returns {string} Formatted size string (e.g. '1.4 MB').
 * @example
 * const formatted = _formatBytes(2048);
 */
function _formatBytes(bytes) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

module.exports = {
  /**
   * Get the current BTicino account and SIP listener connection status.
   *
   * @public
   * @async
   * @param {Object} context - Homey API context.
   * @param {Object} context.homey - Homey app instance.
   * @returns {Promise<{connected: boolean, plantId: string|null, gatewayId: string|null, sipConnected: boolean, tokenExpiresAt: string|null}>}
   * @example
   * const status = await Homey.api('GET', '/account/status');
   */
  async getAccountStatus({ homey }) {
    try {
      const token = homey.settings.get('token');
      const sipAccount = homey.settings.get('sip_account');
      const certs = homey.settings.get('certificates');
      const plantId = homey.settings.get('plantId');
      const gatewayId = homey.settings.get('gatewayId');

      const isConnected = !!(token && sipAccount && certs && plantId && gatewayId);
      let isSipConnected = false;

      if (homey.app.auth && typeof homey.app.auth.isSipListenerConnected === 'function') {
        isSipConnected = homey.app.auth.isSipListenerConnected();
      }

      return {
        connected: isConnected,
        plantId: plantId || null,
        gatewayId: gatewayId || null,
        sipConnected: isSipConnected,
        tokenExpiresAt: token?.expiresAt || null
      };
    } catch (error) {
      homey.app.error('[API:getAccountStatus] Failed to get account status:', error.message);
      return {
        connected: false,
        plantId: null,
        gatewayId: null,
        sipConnected: false,
        error: error.message
      };
    }
  },

  /**
   * Disconnect BTicino account, stopping the SIP listener and marking devices unavailable.
   *
   * @public
   * @async
   * @param {Object} context - Homey API context.
   * @param {Object} context.homey - Homey app instance.
   * @returns {Promise<{success: boolean, error?: string}>}
   * @example
   * const result = await Homey.api('POST', '/account/disconnect');
   */
  async disconnectAccount({ homey }) {
    try {
      await homey.app.disconnectAccount();
      return { success: true };
    } catch (error) {
      homey.app.error('[API:disconnectAccount] Failed to disconnect account:', error.message);
      return { success: false, error: error.message };
    }
  },

  /**
   * Fetch plants from BTicino API and save to /userdata/.
   *
   * @public
   * @async
   * @param {Object} context - Homey API context.
   * @param {Object} context.homey - Homey app instance.
   * @returns {Promise<{success: boolean, filename: string, url: string, recordCount?: number, error?: string}>}
   * @example
   * const result = await Homey.api('GET', '/diagnostic/plants');
   */
  async getDiagnosticPlants({ homey }) {
    const userdataDir = _resolveUserdataDir(homey);
    try {
      const auth = homey.app.auth;

      if (!auth) {
        throw new Error('Authentication not initialized');
      }

      const api = auth.createApiClient();
      const plants = await api.getPlants();

      const data = {
        timestamp: new Date().toISOString(),
        statusCode: 200,
        data: plants
      };

      const filename = 'plants.json';
      const filepath = path.join(userdataDir, filename);
      await fsPromises.writeFile(filepath, JSON.stringify(data, null, 2), 'utf8');

      homey.app.log(`[API:getDiagnosticPlants] Saved plants diagnostic to ${filename}`);

      const localAddress = await homey.cloud.getLocalAddress();
      const appId = homey.manifest ? homey.manifest.id : homey.app.id;
      const downloadUrl = `http://${localAddress}/app/${appId}/userdata/${filename}`;

      return {
        success: true,
        filename,
        url: downloadUrl,
        recordCount: Array.isArray(plants) ? plants.length : 0
      };
    } catch (error) {
      homey.app.error('[API:getDiagnosticPlants] Failed to fetch plants:', error.message);

      const errorData = {
        timestamp: new Date().toISOString(),
        error: error.message,
        statusCode: error.response?.status || 500,
        responseData: error.response?.data || null
      };

      const filename = 'plants_error.json';
      const filepath = path.join(userdataDir, filename);
      await fsPromises.writeFile(filepath, JSON.stringify(errorData, null, 2), 'utf8');

      const localAddress = await homey.cloud.getLocalAddress();
      const appId = homey.manifest ? homey.manifest.id : homey.app.id;
      const downloadUrl = `http://${localAddress}/app/${appId}/userdata/${filename}`;

      return {
        success: false,
        filename,
        url: downloadUrl,
        error: error.message
      };
    }
  },

  /**
   * Fetch modules for a specific plant from BTicino API and save to /userdata/.
   *
   * @public
   * @async
   * @param {Object} context - Homey API context.
   * @param {Object} context.homey - Homey app instance.
   * @returns {Promise<{success: boolean, filename: string, url: string, recordCount?: number, error?: string}>}
   * @example
   * const result = await Homey.api('GET', '/diagnostic/modules');
   */
  async getDiagnosticModules({ homey }) {
    const userdataDir = _resolveUserdataDir(homey);
    try {
      const plantId = homey.settings.get('plantId');

      if (!plantId) {
        throw new Error('No plantId found in settings. Please pair a device first.');
      }

      const auth = homey.app.auth;

      if (!auth) {
        throw new Error('Authentication not initialized');
      }

      const api = auth.createApiClient();
      const modules = await api.getModules(plantId);

      const data = {
        timestamp: new Date().toISOString(),
        plantId,
        statusCode: 200,
        data: modules
      };

      const filename = 'modules.json';
      const filepath = path.join(userdataDir, filename);
      await fsPromises.writeFile(filepath, JSON.stringify(data, null, 2), 'utf8');

      homey.app.log(`[API:getDiagnosticModules] Saved modules diagnostic to ${filename}`);

      const localAddress = await homey.cloud.getLocalAddress();
      const appId = homey.manifest ? homey.manifest.id : homey.app.id;
      const downloadUrl = `http://${localAddress}/app/${appId}/userdata/${filename}`;

      return {
        success: true,
        filename,
        url: downloadUrl,
        recordCount: Array.isArray(modules) ? modules.length : 0
      };
    } catch (error) {
      homey.app.error('[API:getDiagnosticModules] Failed to fetch modules:', error.message);

      const errorData = {
        timestamp: new Date().toISOString(),
        plantId: homey.settings.get('plantId'),
        error: error.message,
        statusCode: error.response?.status || 500,
        responseData: error.response?.data || null
      };

      const filename = 'modules_error.json';
      const filepath = path.join(userdataDir, filename);
      await fsPromises.writeFile(filepath, JSON.stringify(errorData, null, 2), 'utf8');

      const localAddress = await homey.cloud.getLocalAddress();
      const appId = homey.manifest ? homey.manifest.id : homey.app.id;
      const downloadUrl = `http://${localAddress}/app/${appId}/userdata/${filename}`;

      return {
        success: false,
        filename,
        url: downloadUrl,
        error: error.message
      };
    }
  },

  /**
   * Fetch SIP accounts from BTicino API and save to /userdata/.
   *
   * @public
   * @async
   * @param {Object} context - Homey API context.
   * @param {Object} context.homey - Homey app instance.
   * @returns {Promise<{success: boolean, filename: string, url: string, recordCount?: number, error?: string}>}
   * @example
   * const result = await Homey.api('GET', '/diagnostic/sip-accounts');
   */
  async getDiagnosticSipAccounts({ homey }) {
    const userdataDir = _resolveUserdataDir(homey);
    try {
      const auth = homey.app.auth;

      if (!auth) {
        throw new Error('Authentication not initialized');
      }

      const gatewayId = homey.settings.get('gatewayId');

      if (!gatewayId) {
        throw new Error('No gatewayId found in settings. Please pair a device first.');
      }

      const api = auth.createApiClient();
      const sipAccounts = await api.getSipAccounts(gatewayId);

      const data = {
        timestamp: new Date().toISOString(),
        statusCode: 200,
        data: sipAccounts
      };

      const filename = 'sip_accounts.json';
      const filepath = path.join(userdataDir, filename);
      await fsPromises.writeFile(filepath, JSON.stringify(data, null, 2), 'utf8');

      homey.app.log(`[API:getDiagnosticSipAccounts] Saved SIP accounts diagnostic to ${filename}`);

      const localAddress = await homey.cloud.getLocalAddress();
      const appId = homey.manifest ? homey.manifest.id : homey.app.id;
      const downloadUrl = `http://${localAddress}/app/${appId}/userdata/${filename}`;

      return {
        success: true,
        filename,
        url: downloadUrl,
        recordCount: Array.isArray(sipAccounts) ? sipAccounts.length : 0
      };
    } catch (error) {
      homey.app.error('[API:getDiagnosticSipAccounts] Failed to fetch SIP accounts:', error.message);

      const errorData = {
        timestamp: new Date().toISOString(),
        error: error.message,
        statusCode: error.response?.status || 500,
        responseData: error.response?.data || null
      };

      const filename = 'sip_accounts_error.json';
      const filepath = path.join(userdataDir, filename);
      await fsPromises.writeFile(filepath, JSON.stringify(errorData, null, 2), 'utf8');

      const localAddress = await homey.cloud.getLocalAddress();
      const appId = homey.manifest ? homey.manifest.id : homey.app.id;
      const downloadUrl = `http://${localAddress}/app/${appId}/userdata/${filename}`;

      return {
        success: false,
        filename,
        url: downloadUrl,
        error: error.message
      };
    }
  },

  /**
   * List all diagnostic JSON files in /userdata/.
   *
   * @public
   * @async
   * @param {Object} context - Homey API context.
   * @param {Object} context.homey - Homey app instance.
   * @returns {Promise<{success: boolean, files: Array<Object>, count: number, error?: string}>}
   * @example
   * const result = await Homey.api('GET', '/diagnostic/files');
   */
  async listDiagnosticFiles({ homey }) {
    try {
      const userdataDir = _resolveUserdataDir(homey);
      const files = await fsPromises.readdir(userdataDir);

      const diagnosticFiles = [];
      const localAddress = await homey.cloud.getLocalAddress();
      const appId = homey.manifest ? homey.manifest.id : homey.app.id;

      for (const file of files) {
        if (file.endsWith('.json')) {
          const filepath = path.join(userdataDir, file);
          const stats = await fsPromises.stat(filepath);

          diagnosticFiles.push({
            filename: file,
            url: `http://${localAddress}/app/${appId}/userdata/${file}`,
            size: stats.size,
            created: stats.birthtime.toISOString()
          });
        }
      }

      diagnosticFiles.sort((a, b) => new Date(b.created) - new Date(a.created));

      return {
        success: true,
        files: diagnosticFiles,
        count: diagnosticFiles.length
      };
    } catch (error) {
      homey.app.error('[API:listDiagnosticFiles] Failed to list diagnostic files:', error.message);
      return {
        success: false,
        error: error.message,
        files: [],
        count: 0
      };
    }
  },

  /**
   * Delete a diagnostic JSON file from /userdata/.
   *
   * @public
   * @async
   * @param {Object} context - Homey API context.
   * @param {Object} context.homey - Homey app instance.
   * @param {Object} context.params - Route parameters.
   * @param {string} context.params.filename - Name of file to delete.
   * @returns {Promise<{success: boolean, message?: string, deletedFile?: string, error?: string}>}
   * @example
   * const result = await Homey.api('DELETE', '/diagnostic/file/plants.json');
   */
  async deleteDiagnosticFile({ homey, params }) {
    try {
      let { filename } = params;

      if (!filename) {
        throw new Error('filename parameter is required');
      }

      filename = decodeURIComponent(filename);

      if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
        throw new Error('Invalid filename');
      }

      const userdataDir = _resolveUserdataDir(homey);
      const filepath = path.join(userdataDir, filename);

      try {
        await fsPromises.access(filepath);
      } catch (err) {
        return {
          success: false,
          error: `File not found: ${filename}`
        };
      }

      await fsPromises.unlink(filepath);

      homey.app.log(`[API:deleteDiagnosticFile] Deleted diagnostic file: ${filename}`);

      return {
        success: true,
        message: `File ${filename} deleted successfully`,
        deletedFile: filename
      };
    } catch (error) {
      homey.app.error('[API:deleteDiagnosticFile] Failed to delete diagnostic file:', error.message);
      return {
        success: false,
        error: error.message
      };
    }
  },

  /**
   * Delete all diagnostic JSON files from /userdata/.
   *
   * @public
   * @async
   * @param {Object} context - Homey API context.
   * @param {Object} context.homey - Homey app instance.
   * @returns {Promise<{success: boolean, message?: string, deletedCount?: number, error?: string}>}
   * @example
   * const result = await Homey.api('DELETE', '/diagnostic/files');
   */
  async deleteAllDiagnosticFiles({ homey }) {
    try {
      const userdataDir = _resolveUserdataDir(homey);
      const files = await fsPromises.readdir(userdataDir);

      let deletedCount = 0;

      for (const file of files) {
        if (file.endsWith('.json')) {
          const filepath = path.join(userdataDir, file);
          await fsPromises.unlink(filepath);
          deletedCount++;
        }
      }

      homey.app.log(`[API:deleteAllDiagnosticFiles] Deleted ${deletedCount} diagnostic files`);

      return {
        success: true,
        message: `${deletedCount} file(s) deleted successfully`,
        deletedCount
      };
    } catch (error) {
      homey.app.error('[API:deleteAllDiagnosticFiles] Failed to delete diagnostic files:', error.message);
      return {
        success: false,
        error: error.message
      };
    }
  },

  /**
   * Returns metadata for all persisted diagnostic log files and current logging configuration.
   *
   * @public
   * @async
   * @param {Object} context - Homey API context.
   * @param {Object} context.homey - Homey app instance.
   * @returns {Promise<{exists: boolean, files?: Array<Object>, totalSize?: number, totalSizeFormatted?: string, debugEnabled?: boolean, logLevel?: string, error?: string}>}
   * @example
   * const status = await Homey.api('GET', '/log/status');
   */
  async getLogStatus({ homey }) {
    try {
      if (homey.app && typeof homey.app.log === 'function') {
        homey.app.log('[API:getLogStatus] Checking diagnostic log files status...');
      }

      const logManager = homey.app.getLogManager();
      const files = [];
      let totalSize = 0;

      for (let i = 0; i <= MAX_BACKUPS; i++) {
        const filePath = logManager.getLogFilePath(i);
        if (fs.existsSync(filePath)) {
          const stats = fs.statSync(filePath);
          files.push({
            index: i,
            name: _getLogFileName(i),
            path: filePath,
            size: stats.size,
            sizeFormatted: _formatBytes(stats.size),
            modified: stats.mtime.toISOString(),
            isCurrent: i === 0
          });
          totalSize += stats.size;
        }
      }

      return {
        exists: files.length > 0,
        files,
        totalSize,
        totalSizeFormatted: _formatBytes(totalSize),
        debugEnabled: logManager.isDebugEnabled(),
        logLevel: typeof logManager.getLogLevel === 'function' ? logManager.getLogLevel() : 'INFO'
      };
    } catch (error) {
      if (homey.app && typeof homey.app.error === 'function') {
        homey.app.error('[API:getLogStatus] Error:', error.message || error);
      }
      return { exists: false, error: error.message || error };
    }
  },

  /**
   * Builds and returns a direct local HTTP download URL for a diagnostic log file by index.
   *
   * @public
   * @async
   * @param {Object} context - Homey API context.
   * @param {Object} context.homey - Homey app instance.
   * @param {Object} context.params - Route parameters.
   * @param {string|number} context.params.index - Rotation index (0 for active, 1-2 for backups).
   * @returns {Promise<string>} Direct local download URL.
   * @throws {Error} When index is invalid or log file does not exist.
   * @example
   * const url = await Homey.api('GET', '/log/download/0');
   */
  async getLogDownloadFile({ homey, params }) {
    try {
      const index = parseInt(params.index, 10);
      if (isNaN(index) || index < 0 || index > MAX_BACKUPS) {
        throw new Error('Invalid file index');
      }

      const logManager = homey.app.getLogManager();
      const filePath = logManager.getLogFilePath(index);
      const fileName = path.basename(filePath) || _getLogFileName(index);

      if (!fs.existsSync(filePath)) {
        throw new Error(`Log file not found: ${fileName}`);
      }

      const appId = homey.manifest ? homey.manifest.id : homey.app.id;
      const localAddress = await homey.cloud.getLocalAddress();
      const downloadUrl = `http://${localAddress}/app/${appId}/userdata/${fileName}`;

      if (homey.app && typeof homey.app.log === 'function') {
        homey.app.log(`[API:getLogDownloadFile] Generated download URL for ${fileName}: ${downloadUrl}`);
      }
      return downloadUrl;
    } catch (error) {
      if (homey.app && typeof homey.app.error === 'function') {
        homey.app.error('[API:getLogDownloadFile] Error:', error.message || error);
      }
      throw error;
    }
  },

  /**
   * Deletes a single diagnostic log file by rotation index.
   *
   * @public
   * @async
   * @param {Object} context - Homey API context.
   * @param {Object} context.homey - Homey app instance.
   * @param {Object} context.params - Route parameters.
   * @param {string|number} context.params.index - Rotation index or 'all'.
   * @returns {Promise<{success: boolean, deletedFile?: string, error?: string}>}
   * @example
   * const res = await Homey.api('DELETE', '/log/0');
   */
  async deleteLogFile({ homey, params }) {
    try {
      if (params && params.index === 'all') {
        return this.deleteAllLogs({ homey });
      }

      const index = parseInt(params.index, 10);
      if (isNaN(index) || index < 0 || index > MAX_BACKUPS) {
        throw new Error('Invalid file index');
      }

      const logManager = homey.app.getLogManager();
      const filePath = logManager.getLogFilePath(index);
      const fileName = _getLogFileName(index);

      if (index === 0) logManager.clearWriteQueue();
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);

      if (homey.app && typeof homey.app.log === 'function') {
        homey.app.log(`[API:deleteLogFile] Deleted file: ${fileName}`);
      }
      return { success: true, deletedFile: fileName };
    } catch (error) {
      if (homey.app && typeof homey.app.error === 'function') {
        homey.app.error('[API:deleteLogFile] Error:', error.message || error);
      }
      return { success: false, error: error.message || error };
    }
  },

  /**
   * Clears the write queue and deletes all diagnostic log files.
   *
   * @public
   * @async
   * @param {Object} context - Homey API context.
   * @param {Object} context.homey - Homey app instance.
   * @returns {Promise<{success: boolean, error?: string}>}
   * @example
   * const res = await Homey.api('DELETE', '/log/all');
   */
  async deleteAllLogs({ homey }) {
    try {
      if (homey.app && typeof homey.app.log === 'function') {
        homey.app.log('[API:deleteAllLogs] Deleting all diagnostic log files...');
      }

      const logManager = homey.app.getLogManager();
      await logManager.clearLogs();
      return { success: true };
    } catch (error) {
      if (homey.app && typeof homey.app.error === 'function') {
        homey.app.error('[API:deleteAllLogs] Error:', error.message || error);
      }
      return { success: false, error: error.message || error };
    }
  }
};
