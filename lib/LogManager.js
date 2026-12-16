'use strict';

const fs = require('fs');
const path = require('path');

const SETTING_DEBUG_LOGGING = 'debug_logging_enabled';
const SETTING_LEGACY_DEBUG = 'debugEnabled';
const SETTING_DEBUG_LOG_LEVEL = 'debug_log_level';
const MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_LOG_FILES = 3;
const MAX_QUEUE_SIZE = 2000;
const BASE_LOG_FILENAME = 'app_debug.log';

/**
 * Persistent, rotatable diagnostic file logger for Homey Pro SDK v3 apps.
 * Writes sanitized logs asynchronously to /userdata with multi-file rotation
 * (max 3 files x 2 MB keeping .log extensions) and configurable verbosity (INFO / DEBUG).
 *
 * @class LogManager
 */
class LogManager {

  /**
   * Initializes LogManager with app context and optional configuration overrides.
   *
   * @public
   * @param {Object} app - The Homey App instance.
   * @param {Object} [options={}] - Optional configuration overrides.
   * @param {number} [options.maxFileSizeBytes] - Maximum file size in bytes before rotation (default 2 MB).
   * @param {number} [options.maxLogFiles] - Maximum number of rotated log files to retain (default 3).
   * @param {number} [options.maxQueueSize] - Maximum number of queued log lines in memory (default 2000).
   * @example
   * const logManager = new LogManager(this);
   * await logManager.init();
   */
  constructor(app, options = {}) {
    this._app = app;
    this._nativeLog = typeof options.nativeLog === 'function'
      ? options.nativeLog
      : (app && typeof app.log === 'function' ? app.log.bind(app) : console.log.bind(console));
    this._nativeError = typeof options.nativeError === 'function'
      ? options.nativeError
      : (app && typeof app.error === 'function' ? app.error.bind(app) : console.error.bind(console));
    this._maxFileSizeBytes = Number(options.maxFileSizeBytes) > 0 ? Number(options.maxFileSizeBytes) : MAX_FILE_SIZE_BYTES;
    this._maxLogFiles = Number(options.maxLogFiles) >= 1 ? Number(options.maxLogFiles) : MAX_LOG_FILES;
    this._maxQueueSize = Number(options.maxQueueSize) >= 1 ? Number(options.maxQueueSize) : MAX_QUEUE_SIZE;
    this._isDebugEnabled = false;
    this._logLevel = 'INFO';
    this._logDirectory = this._resolveLogDirectory();
    this._isWriting = false;
    this._activeWritePromise = null;
    this._writeQueue = [];
  }

  /**
   * Initializes the logger directory and reads saved debug settings.
   * Migrates legacy 'debugEnabled' setting into 'debug_logging_enabled' if needed.
   *
   * @public
   * @async
   * @returns {Promise<void>}
   * @example
   * await logManager.init();
   */
  async init() {
    try {
      this._ensureLogDirectory();

      let savedSetting = this._app.homey.settings.get(SETTING_DEBUG_LOGGING);
      if (savedSetting === undefined || savedSetting === null) {
        const legacySetting = this._app.homey.settings.get(SETTING_LEGACY_DEBUG);
        if (legacySetting !== undefined && legacySetting !== null) {
          savedSetting = legacySetting === true || legacySetting === 'true';
          this._app.homey.settings.set(SETTING_DEBUG_LOGGING, savedSetting);
        }
      }

      this._isDebugEnabled = savedSetting === true || savedSetting === 'true';
      const savedLevel = this._app.homey.settings.get(SETTING_DEBUG_LOG_LEVEL);
      this._logLevel = (String(savedLevel || 'INFO').toUpperCase().trim() === 'DEBUG') ? 'DEBUG' : 'INFO';

      this._nativeLog(`[LogManager:init] Target log directory: ${this._logDirectory}`);
      this._nativeLog(`[LogManager:init] Debug logging is currently ${this._isDebugEnabled ? 'ENABLED' : 'DISABLED'} (Level: ${this._logLevel})`);
    } catch (error) {
      this._nativeError('[LogManager:init] Failed to initialize LogManager:', error.message || error);
    }
  }

  /**
   * Checks if debug logging is currently enabled.
   *
   * @public
   * @returns {boolean} True if persistent debug logging is enabled.
   * @example
   * if (logManager.isDebugEnabled()) { ... }
   */
  isDebugEnabled() {
    return this._isDebugEnabled;
  }

  /**
   * Returns the current diagnostic log verbosity level ('INFO' or 'DEBUG').
   *
   * @public
   * @returns {string} 'INFO' or 'DEBUG'.
   * @example
   * const level = logManager.getLogLevel();
   */
  getLogLevel() {
    return this._logLevel;
  }

  /**
   * Returns the resolved persistent log directory path.
   *
   * @public
   * @returns {string} Absolute path to the log directory.
   * @example
   * const dir = logManager.getLogDirectory();
   */
  getLogDirectory() {
    return this._logDirectory;
  }

  /**
   * Sets the diagnostic log verbosity level and persists it to settings.
   *
   * @public
   * @async
   * @param {string} level - 'INFO' or 'DEBUG'.
   * @returns {Promise<string>} The normalized log level.
   * @example
   * await logManager.setLogLevel('DEBUG');
   */
  async setLogLevel(level) {
    const normalized = String(level || 'INFO').toUpperCase().trim();
    const nextLevel = (normalized === 'DEBUG') ? 'DEBUG' : 'INFO';
    const changed = this._logLevel !== nextLevel;
    this._logLevel = nextLevel;
    if (this._app.homey.settings.get(SETTING_DEBUG_LOG_LEVEL) !== this._logLevel) {
      this._app.homey.settings.set(SETTING_DEBUG_LOG_LEVEL, this._logLevel);
    }
    if (changed) {
      this._nativeLog(`[LogManager:setLogLevel] Log level changed to: ${this._logLevel}`);
      if (this._isDebugEnabled) {
        this.writeLog('INFO', 'LogManager:setLogLevel', `Diagnostic log level set to ${this._logLevel}.`);
      }
    }
    return this._logLevel;
  }

  /**
   * Updates debug logging state and persists it to Homey settings.
   *
   * @public
   * @async
   * @param {boolean} enabled - True to enable, false to disable.
   * @returns {Promise<boolean>} The updated debug logging state.
   * @example
   * await logManager.setDebugEnabled(true);
   */
  async setDebugEnabled(enabled) {
    const nextEnabled = enabled === true || enabled === 'true';
    const changed = this._isDebugEnabled !== nextEnabled;
    this._isDebugEnabled = nextEnabled;
    if (this._app.homey.settings.get(SETTING_DEBUG_LOGGING) !== this._isDebugEnabled) {
      this._app.homey.settings.set(SETTING_DEBUG_LOGGING, this._isDebugEnabled);
    }
    if (changed) {
      this._nativeLog(`[LogManager:setDebugEnabled] Debug logging state changed to: ${this._isDebugEnabled}`);
      if (this._isDebugEnabled) {
        this.writeLog('INFO', 'LogManager:setDebugEnabled', 'Debug logging has been enabled by user.');
      }
    }
    return this._isDebugEnabled;
  }

  /**
   * Enqueues a formatted, sanitized log message for background disk writing.
   *
   * @public
   * @param {string} level - Log level ('INFO', 'DEBUG', 'WARN', 'ERROR').
   * @param {string} tag - Context identifier (e.g. 'Driver:init').
   * @param {*} message - Log payload (string, object, or Error).
   * @returns {void}
   * @example
   * logManager.writeLog('INFO', 'App:onInit', 'Service connected');
   */
  writeLog(level, tag, message) {
    if (!this._isDebugEnabled) return;
    const normalizedLevel = String(level || 'INFO').toUpperCase();
    if (this._logLevel !== 'DEBUG' && normalizedLevel === 'DEBUG') return;
    if (message === null || message === undefined) return;

    const textContent = this._formatMessage(message);
    if (!textContent || textContent === 'null' || textContent === 'undefined') return;

    const timestamp = new Date().toISOString();
    const sanitizedText = this._sanitize(textContent);
    const cleanTag = String(tag || 'App').trim();
    const logLine = `[${timestamp}] [${normalizedLevel}] [${cleanTag}] ${sanitizedText}\n`;

    this._enqueueWrite(logLine);
  }

  /**
   * Clears the in-memory write buffer.
   *
   * @public
   * @returns {void}
   * @example
   * logManager.clearWriteQueue();
   */
  clearWriteQueue() {
    this._writeQueue = [];
  }

  /**
   * Flushes all currently queued log lines to disk immediately.
   *
   * @public
   * @async
   * @returns {Promise<void>}
   * @example
   * await logManager.flush();
   */
  async flush() {
    if (this._activeWritePromise) {
      await this._activeWritePromise.catch(() => {});
    }
    if (this._writeQueue.length === 0) return;
    try {
      this._isWriting = true;
      await this._processWriteQueue();
    } catch (error) {
      this._nativeError('[LogManager:flush] Failed to flush log queue:', error.message || error);
    } finally {
      this._isWriting = false;
    }
  }

  /**
   * Returns the absolute path of a log file by its rotation index.
   *
   * @public
   * @param {number} index - The rotation index (0 for active, 1+ for backups).
   * @returns {string} The absolute path to the log file.
   * @example
   * const activeLogPath = logManager.getLogFilePath(0);
   */
  getLogFilePath(index) {
    return this._getLogFilePath(index);
  }

  /**
   * Clears and deletes all stored log files and resets the write buffer.
   *
   * @public
   * @async
   * @returns {Promise<boolean>} True if all log files were cleared.
   * @throws {Error} Propagates unexpected filesystem errors.
   * @example
   * await logManager.clearLogs();
   */
  async clearLogs() {
    try {
      this._writeQueue = [];
      for (let i = 0; i < this._maxLogFiles; i++) {
        const filePath = this._getLogFilePath(i);
        if (fs.existsSync(filePath)) {
          await fs.promises.unlink(filePath).catch(() => {});
        }
      }
      this._nativeLog('[LogManager:clearLogs] All diagnostic log files cleared successfully.');
      return true;
    } catch (error) {
      this._nativeError('[LogManager:clearLogs] Failed to clear log files:', error.message || error);
      throw error;
    }
  }

  /**
   * Resolves the persistent writable directory for log files.
   *
   * @private
   * @returns {string} Target directory path.
   */
  _resolveLogDirectory() {
    if (fs.existsSync('/userdata')) return '/userdata';
    if (this._app && this._app.homey && this._app.homey.dir) {
      return path.join(this._app.homey.dir, 'userdata');
    }
    return path.join(process.cwd(), 'userdata');
  }

  /**
   * Ensures the resolved log directory exists on disk.
   *
   * @private
   * @returns {void}
   */
  _ensureLogDirectory() {
    if (!fs.existsSync(this._logDirectory)) {
      try {
        fs.mkdirSync(this._logDirectory, { recursive: true });
      } catch (error) {
        this._nativeError('[LogManager:_ensureLogDirectory] Failed to create log directory:', error.message || error);
      }
    }
  }

  /**
   * Safely formats a log payload (Error, Object, or primitive) to string.
   *
   * @private
   * @param {*} message - Payload to format.
   * @returns {string} Formatted text representation.
   */
  _formatMessage(message) {
    if (message instanceof Error) {
      return message.stack || message.message || String(message);
    }
    if (typeof message === 'object') {
      try {
        return JSON.stringify(message);
      } catch (_) {
        return String(message);
      }
    }
    return String(message);
  }

  /**
   * Computes the filesystem path for a log file at the specified rotation index.
   *
   * @private
   * @param {number} index - Rotation index (0 for active, 1..n for backups).
   * @returns {string} Resolved file path.
   */
  _getLogFilePath(index) {
    if (index === 0) return path.join(this._logDirectory, BASE_LOG_FILENAME);
    const baseStem = BASE_LOG_FILENAME.endsWith('.log') ? BASE_LOG_FILENAME.slice(0, -4) : BASE_LOG_FILENAME;
    const standardPath = path.join(this._logDirectory, `${baseStem}_${index}.log`);
    if (fs.existsSync(standardPath)) return standardPath;
    // Fallback checks for legacy naming conventions (.1.log or .log.1)
    const legacyDotLog = path.join(this._logDirectory, `app_debug.${index}.log`);
    if (fs.existsSync(legacyDotLog)) return legacyDotLog;
    const legacyNumbered = path.join(this._logDirectory, `${BASE_LOG_FILENAME}.${index}`);
    if (fs.existsSync(legacyNumbered)) return legacyNumbered;
    return standardPath;
  }

  /**
   * Pushes a formatted line to the bounded in-memory write queue and triggers async flush.
   *
   * @private
   * @param {string} line - Formatted and sanitized log line.
   * @returns {void}
   */
  _enqueueWrite(line) {
    this._writeQueue.push(line);
    if (this._writeQueue.length > this._maxQueueSize) {
      this._writeQueue.splice(0, this._writeQueue.length - this._maxQueueSize);
    }
    this._scheduleProcessing();
  }

  /**
   * Schedules asynchronous queue processing via setImmediate to avoid blocking or stack overflow.
   *
   * @private
   * @returns {void}
   */
  _scheduleProcessing() {
    if (this._isWriting) return;
    this._isWriting = true;

    setImmediate(() => {
      this._activeWritePromise = (async () => {
        try {
          await this._processWriteQueue();
        } catch (err) {
          this._nativeError('[LogManager:_scheduleProcessing] Error writing log batch:', err.message || err);
        } finally {
          this._isWriting = false;
          this._activeWritePromise = null;
          if (this._writeQueue.length > 0) {
            this._scheduleProcessing();
          }
        }
      })();
    });
  }

  /**
   * Drains the in-memory queue in batches and performs file rotation when needed.
   *
   * @private
   * @async
   * @returns {Promise<void>}
   */
  async _processWriteQueue() {
    if (this._writeQueue.length === 0) return;
    this._ensureLogDirectory();
    const activeFilePath = this._getLogFilePath(0);

    while (this._writeQueue.length > 0) {
      await this._checkAndRotateFile(activeFilePath);
      const batch = this._writeQueue.splice(0, 100).join('');
      await fs.promises.appendFile(activeFilePath, batch, 'utf8');
    }
  }

  /**
   * Checks active log file size and rotates backups up to MAX_LOG_FILES.
   *
   * @private
   * @async
   * @param {string} activeFilePath - Path to the active log file (index 0).
   * @returns {Promise<void>}
   */
  async _checkAndRotateFile(activeFilePath) {
    try {
      if (!fs.existsSync(activeFilePath)) return;
      const stats = await fs.promises.stat(activeFilePath).catch(() => null);
      if (!stats || stats.size < this._maxFileSizeBytes) return;

      const oldestIndex = this._maxLogFiles - 1;
      const oldestPath = this._getLogFilePath(oldestIndex);
      if (fs.existsSync(oldestPath)) {
        await fs.promises.unlink(oldestPath).catch(() => {});
      }

      for (let i = oldestIndex - 1; i >= 1; i--) {
        const currentPath = this._getLogFilePath(i);
        const nextPath = this._getLogFilePath(i + 1);
        if (fs.existsSync(currentPath)) {
          if (fs.existsSync(nextPath)) {
            await fs.promises.unlink(nextPath).catch(() => {});
          }
          await fs.promises.rename(currentPath, nextPath).catch(() => {});
        }
      }

      const firstBackupPath = this._getLogFilePath(1);
      if (fs.existsSync(firstBackupPath)) {
        await fs.promises.unlink(firstBackupPath).catch(() => {});
      }
      await fs.promises.rename(activeFilePath, firstBackupPath).catch(() => {});
    } catch (error) {
      this._nativeError('[LogManager:_checkAndRotateFile] Failed to rotate log file:', error.message || error);
    }
  }

  /**
   * Sanitizes credentials, OAuth tokens, private keys, and PII before persisting logs.
   *
   * @private
   * @param {string} text - Raw log text.
   * @returns {string} Sanitized log text.
   */
  _sanitize(text) {
    if (!text || typeof text !== 'string') return text;
    return text
      .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[PRIVATE KEY ***MASKED***]')
      .replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g, '[CERTIFICATE ***MASKED***]')
      .replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer ***MASKED***')
      .replace(/\b(password|sipPassword|client_secret|client_id|access_token|b2cAccessToken|refresh_token|b2cRefreshToken|id_token|b2cIdToken|subscription-key|ocp-apim-subscription-key|code)(["']?\s*[:=]\s*["']?)([^"'\s&,;]{1,2000})(["']?)/gi, '$1$2***MASKED***$4')
      .replace(/\b(response|nonce|cnonce)(=["'])([^"']+)(["'])/gi, '$1$2***MASKED***$4')
      .replace(/\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,10}\b/gi, '***@***.***');
  }

}

module.exports = LogManager;
