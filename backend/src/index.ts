import express from 'express';
import { createServer } from 'http';
import { createServer as createHttpsServer } from 'https';
import path from 'path';
import fs from 'fs';
import { config, loadTlsOptions } from './config.js';
import { httpsRedirect } from './middleware/httpsRedirect.js';
import { accessAuth } from './middleware/accessAuth.js';
import { errorHandler } from './middleware/errorHandler.js';
import { setupWsProxy } from './services/wsProxy.js';
import { refreshTaskVersions } from './services/downloadManager.js';
import authRoutes from './routes/auth.js';
import searchRoutes from './routes/search.js';
import downloadRoutes from './routes/downloads.js';
import serverDownloadRoutes from './routes/serverDownloads.js';
import serverVersionRoutes from './routes/serverVersions.js';
import packageRoutes from './routes/packages.js';
import installRoutes, { localNetworkAddress } from './routes/install.js';
import caRoutes from './routes/ca.js';
import settingsRoutes from './routes/settings.js';
import bagRoutes from './routes/bag.js';

const app = express();

// Middleware
app.use(httpsRedirect);
app.use(express.json({ limit: '50mb' }));

// API routes
app.use('/api', accessAuth);
app.use('/api', authRoutes);
app.use('/api', searchRoutes);
app.use('/api', downloadRoutes);
app.use('/api', serverDownloadRoutes);
app.use('/api', serverVersionRoutes);
app.use('/api', packageRoutes);
app.use('/api', installRoutes);
app.use('/api', settingsRoutes);
app.use('/api', bagRoutes);

app.use('/', caRoutes);

// Serve static frontend files
const publicDir = path.resolve(import.meta.dirname, '../public');
app.use(express.static(publicDir));

// SPA fallback: serve index.html for non-API routes
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api')) {
    return next();
  }
  const indexPath = path.join(publicDir, 'index.html');
  if (fs.existsSync(indexPath)) {
    res.sendFile(indexPath);
  } else {
    next();
  }
});

// Error handler (must be last)
app.use(errorHandler);

// Create the server. iOS only installs from an HTTPS manifest, so a local
// certificate upgrades the listener instead of asking the user for a proxy.
const tls = loadTlsOptions();
const server = tls ? createHttpsServer(tls, app) : createServer(app);
const scheme = tls ? 'https' : 'http';

// WebSocket proxy for Apple TCP connections
setupWsProxy(server);

// Bootstrap listener: the phone must download the CA before it can trust the
// HTTPS listener, but Safari refuses to browse an untrusted https page. A plain
// HTTP port serves just /ca and /ca.crt and forwards everything else to HTTPS.
if (tls) {
  const bootstrap = createServer((req, res) => {
    if (req.url === '/ca' || req.url === '/ca.crt') {
      app(req, res);
      return;
    }
    const hostname = (req.headers.host || '').split(':')[0];
    res.writeHead(302, { Location: `https://${hostname}:${config.port}${req.url || '/'}` });
    res.end();
  });
  // The bootstrap port is a convenience, not a requirement: an orphaned process
  // holding it must not take the whole server down.
  bootstrap.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRINUSE') {
      console.warn(
        `Port ${config.port + 1} is busy, so the HTTP certificate bootstrap is disabled. ` +
          'Download the CA from another machine, or stop whatever is using that port.',
      );
      return;
    }
    console.warn(`HTTP bootstrap failed: ${error.message}`);
  });

  bootstrap.listen(config.port + 1, () => {
    console.log(`HTTP bootstrap on port ${config.port + 1} (serves /ca, redirects the rest to HTTPS)`);
  });
}

// Ensure data directory exists
fs.mkdirSync(config.dataDir, { recursive: true });

// Without this handler a busy port surfaces as a raw `node:events` stack trace,
// which tells the user nothing. Report the actual cause instead.
server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EADDRINUSE') {
    console.error(
      `Port ${config.port} is already in use — AssppWeb is probably already running. ` +
        `Open ${scheme}://localhost:${config.port} or start on another port with -Port <number>.`,
    );
  } else if (error.code === 'EACCES') {
    console.error(`Port ${config.port} requires administrator privileges; pick a port above 1024.`);
  } else {
    console.error(`Failed to listen on port ${config.port}: ${error.message}`);
  }
  process.exit(1);
});

server.listen(config.port, () => {
  console.log(`Server listening on port ${config.port} (${scheme})`);
  console.log(`Data directory: ${path.resolve(config.dataDir)}`);
  // Older tasks were labelled with the latest App Store version even when they
  // held an older build; correct them from the packages themselves.
  refreshTaskVersions();
  if (!tls) {
    console.log('No certificate found: installs from a phone need HTTPS (run backend/scripts/make-local-cert.ps1).');
  }

  // Printing the LAN address makes it obvious what to type on the phone; the
  // install QR code uses this same address when the page is opened via localhost.
  if (!config.publicBaseUrl) {
    const lan = localNetworkAddress();
    if (lan) {
      console.log(`On this network: ${scheme}://${lan}:${config.port}`);
      if (scheme === 'https') {
        console.log(`Trust the CA on the phone first: http://${lan}:${config.port + 1}/ca`);
      } else {
        console.log('iOS requires HTTPS for install links; run backend/scripts/make-local-cert.ps1 to enable it.');
      }
    } else {
      console.log('No LAN address detected; install links will point at localhost.');
    }
  }
});

export { app, server };
