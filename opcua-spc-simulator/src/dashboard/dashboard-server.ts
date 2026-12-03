/**
 * Web Dashboard Server
 * Provides a web interface to monitor and control the OPC UA simulator
 */

import express, { Express, Request, Response } from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import http from 'http';
import path from 'path';
import { ParameterSimulator, ParameterState } from '../simulation/parameter-simulator';
import { StationStateMachine } from '../simulation/station-state-machine';
import { listScenarios } from '../simulation/scenarios';
import { AcquisitionStatus, ScenarioParamDef, ScenarioParams } from '../types';
import { NON_GOOD_QUALITY_KEYS, isValidQualityKey } from '../opcua/quality-codes';
import type { WriteJournal, WriteJournalSummary } from '../opcua/write-journal';

export interface OpcuaClientInfo {
  sessionName: string;
  clientDescription: string;
  channelId: number | null;
  creationDate: Date;
}

export interface OpcuaClientsAccessor {
  getConnectedClientCount(): number;
  getConnectedClientsInfo(): {
    sessionCount: number;
    channelCount: number;
    clients: OpcuaClientInfo[];
  };
  disconnectAllClients(): number;
  setConnectionBlocking(enabled: boolean): number;
  isConnectionBlocked(): boolean;
  getHeartbeatSimulationEnabled(): boolean;
  setHeartbeatSimulationEnabled(enabled: boolean): void;
  getStorageFillOverride(): number | null;
  setStorageFillOverride(value: number | null): void;
}

export interface PersistenceStore {
  clearPersistedState(): void;
  clearHistory(): number;
}

export interface DashboardOptions {
  port: number;
  simulator: ParameterSimulator;
  stateMachine: StationStateMachine;
  opcuaServer?: OpcuaClientsAccessor;
  store?: PersistenceStore;
  nodesetMode?: boolean;
  /** Journal des écritures OPC UA reçues (données envoyées au datalogger) */
  writeJournal?: WriteJournal;
  /** Modèle étendu (--extended-config) */
  extendedConfig?: boolean;
}

interface DashboardState {
  stationState: {
    status: AcquisitionStatus;
    statusName: string;
    startedAt: Date | null;
    stoppedAt: Date | null;
  };
  scenario: {
    name: string;
    description: string;
    paramDefs: ScenarioParamDef[];
    params: ScenarioParams;
  };
  frequencies: {
    spcFrequency: number;
    engFrequency: number;
  };
  forceSpcEmission: boolean;
  heartbeatSimulationEnabled: boolean;
  storageFillOverride: number | null;
  parameters: {
    index: number;
    name: string;
    enabled: boolean;
    sampleValue: number;
    engValue: number;
    sampleValueOverride: number | null;
    qualityOverride: string | null;
    sampleIndex: number;
    unit: string;
    target: number;
    usl: number;
    lsl: number;
    ucl: number;
    lcl: number;
  }[];
  availableScenarios: { name: string; description: string }[];
  uptime: number;
  opcuaClients: {
    sessionCount: number;
    channelCount: number;
    clients: OpcuaClientInfo[];
  };
  connectionBlocked: boolean;
  nodesetMode: boolean;
  qualityOptions: string[];
  writes: WriteJournalSummary | null;
  extendedConfig: boolean;
}

export class DashboardServer {
  private app: Express;
  private server: http.Server;
  private wss: WebSocketServer;
  private options: DashboardOptions;
  private updateInterval: NodeJS.Timeout | null = null;
  private clients: Set<WebSocket> = new Set();

  constructor(options: DashboardOptions) {
    this.options = options;
    this.app = express();
    this.server = http.createServer(this.app);
    this.wss = new WebSocketServer({ server: this.server });

    this.setupRoutes();
    this.setupWebSocket();
  }

  private getStatusName(status: AcquisitionStatus): string {
    const names: Record<AcquisitionStatus, string> = {
      [AcquisitionStatus.NotConfigured]: 'Not Configured',
      [AcquisitionStatus.Idle]: 'Idle',
      [AcquisitionStatus.AcquisitionStarted]: 'Acquisition Started',
      [AcquisitionStatus.AcquisitionStopped]: 'Acquisition Stopped',
      [AcquisitionStatus.Configuring]: 'Configuring',
      [AcquisitionStatus.ConfigurationError]: 'Configuration Error',
    };
    return names[status] || 'Unknown';
  }

  private getDashboardState(): DashboardState {
    const state = this.options.stateMachine.getState();
    const currentScenario = this.options.simulator.getCurrentScenario();
    const parameterStates = this.options.simulator.getAllStates();
    const frequencies = this.options.simulator.getFrequencies();

    const parameters = Array.from(parameterStates.entries()).map(([index, pState]) => ({
      index,
      name: pState.config.displayName,
      enabled: pState.config.enabled,
      sampleValue: pState.sampleValue,
      engValue: pState.engValue,
      sampleValueOverride: this.options.simulator.getSampleValueOverride(index),
      qualityOverride: this.options.simulator.getQualityOverride(index),
      sampleIndex: pState.sampleIndex,
      unit: pState.config.unit,
      target: pState.config.toleranceLimits.target,
      usl: pState.config.toleranceLimits.usl,
      lsl: pState.config.toleranceLimits.lsl,
      ucl: pState.config.controlLimits.ucl,
      lcl: pState.config.controlLimits.lcl,
    }));

    // Get OPC UA client info if server is available
    const opcuaClients = this.options.opcuaServer
      ? this.options.opcuaServer.getConnectedClientsInfo()
      : { sessionCount: 0, channelCount: 0, clients: [] };

    // Get connection blocking status
    const connectionBlocked = this.options.opcuaServer
      ? this.options.opcuaServer.isConnectionBlocked()
      : false;

    return {
      stationState: {
        status: state.status,
        statusName: this.getStatusName(state.status),
        startedAt: state.startedAt,
        stoppedAt: state.stoppedAt,
      },
      scenario: {
        name: currentScenario.name,
        description: currentScenario.description,
        paramDefs: this.options.simulator.getScenarioParamDefs(),
        params: this.options.simulator.getScenarioParams(),
      },
      frequencies,
      forceSpcEmission: this.options.simulator.getForceSpcEmission(),
      heartbeatSimulationEnabled: this.options.opcuaServer?.getHeartbeatSimulationEnabled() ?? true,
      storageFillOverride: this.options.opcuaServer?.getStorageFillOverride() ?? null,
      parameters,
      availableScenarios: listScenarios(),
      uptime: process.uptime(),
      opcuaClients,
      connectionBlocked,
      nodesetMode: !!this.options.nodesetMode,
      extendedConfig: !!this.options.extendedConfig,
      qualityOptions: NON_GOOD_QUALITY_KEYS,
      writes: this.options.writeJournal?.getSummary() ?? null,
    };
  }

  private setupRoutes(): void {
    // Serve static files
    this.app.use(express.static(path.join(__dirname, 'public')));
    this.app.use(express.json());

    // API: Get current state
    this.app.get('/api/state', (req: Request, res: Response) => {
      res.json(this.getDashboardState());
    });

    // API: Get available scenarios
    this.app.get('/api/scenarios', (req: Request, res: Response) => {
      res.json(listScenarios());
    });

    // API: Change scenario
    this.app.post('/api/scenario', (req: Request, res: Response) => {
      const { name } = req.body;
      if (!name) {
        return res.status(400).json({ error: 'Scenario name required' });
      }

      try {
        this.options.simulator.setScenario(name);
        this.broadcastState();
        res.json({ success: true, scenario: name });
      } catch (error) {
        res.status(400).json({ error: `Invalid scenario: ${name}` });
      }
    });

    // API: Set frequencies
    this.app.post('/api/frequency', (req: Request, res: Response) => {
      const { spcFrequency, engFrequency } = req.body;

      try {
        if (spcFrequency !== undefined) {
          this.options.simulator.setSpcFrequency(parseInt(spcFrequency, 10));
        }
        if (engFrequency !== undefined) {
          this.options.simulator.setEngFrequency(parseInt(engFrequency, 10));
        }
        this.broadcastState();
        res.json({ success: true, frequencies: this.options.simulator.getFrequencies() });
      } catch (error) {
        res.status(500).json({ error: `Failed to set frequency: ${error}` });
      }
    });

    // API: Set scenario parameters
    this.app.post('/api/scenario-params', (req: Request, res: Response) => {
      const params = req.body;

      try {
        if (typeof params === 'object' && params !== null) {
          this.options.simulator.setScenarioParams(params);
        }
        this.broadcastState();
        res.json({ success: true, params: this.options.simulator.getScenarioParams() });
      } catch (error) {
        res.status(500).json({ error: `Failed to set scenario params: ${error}` });
      }
    });

    // API: Set heartbeat simulation
    this.app.post('/api/heartbeat-simulation', (req: Request, res: Response) => {
      const { enabled } = req.body;

      if (typeof enabled !== 'boolean') {
        return res.status(400).json({ error: 'enabled must be boolean' });
      }

      if (!this.options.opcuaServer) {
        return res.status(400).json({ error: 'OPC UA server not available' });
      }

      try {
        this.options.opcuaServer.setHeartbeatSimulationEnabled(enabled);
        this.broadcastState();
        res.json({
          success: true,
          heartbeatSimulationEnabled: this.options.opcuaServer.getHeartbeatSimulationEnabled()
        });
      } catch (error) {
        res.status(500).json({ error: `Failed to set heartbeat simulation: ${error}` });
      }
    });

    // API: Set storage fill percentage override
    this.app.post('/api/storage-fill', (req: Request, res: Response) => {
      const { value } = req.body;

      if (typeof value !== 'number' || value < 0 || value > 100) {
        return res.status(400).json({ error: 'value must be a number between 0 and 100' });
      }

      if (!this.options.opcuaServer) {
        return res.status(400).json({ error: 'OPC UA server not available' });
      }

      try {
        this.options.opcuaServer.setStorageFillOverride(value);
        this.broadcastState();
        res.json({ success: true, value });
      } catch (error) {
        res.status(500).json({ error: `Failed to set storage fill: ${error}` });
      }
    });

    // API: Force SampleValue per parameter (null = auto)
    this.app.post('/api/sample-value-override', (req: Request, res: Response) => {
      const { parameterIndex, value } = req.body;

      if (typeof parameterIndex !== 'number') {
        return res.status(400).json({ error: 'parameterIndex must be a number' });
      }
      if (value !== null && typeof value !== 'number') {
        return res.status(400).json({ error: 'value must be a number or null' });
      }

      try {
        this.options.simulator.setSampleValueOverride(parameterIndex, value);
        this.broadcastState();
        res.json({ success: true, parameterIndex, sampleValueOverride: this.options.simulator.getSampleValueOverride(parameterIndex) });
      } catch (error) {
        res.status(500).json({ error: `Failed to set SampleValue override: ${error}` });
      }
    });

    // API: Force OPC UA quality per parameter (null = Good)
    this.app.post('/api/quality-override', (req: Request, res: Response) => {
      const { parameterIndex, quality } = req.body;

      if (typeof parameterIndex !== 'number') {
        return res.status(400).json({ error: 'parameterIndex must be a number' });
      }
      if (quality !== null && (typeof quality !== 'string' || !isValidQualityKey(quality))) {
        return res.status(400).json({ error: 'quality must be a valid quality key or null' });
      }

      try {
        this.options.simulator.setQualityOverride(parameterIndex, quality);
        this.broadcastState();
        res.json({ success: true, parameterIndex, qualityOverride: this.options.simulator.getQualityOverride(parameterIndex) });
      } catch (error) {
        res.status(500).json({ error: `Failed to set quality override: ${error}` });
      }
    });

    // API: Set force SPC emission
    this.app.post('/api/force-spc-emission', (req: Request, res: Response) => {
      const { forceSpcEmission } = req.body;

      if (typeof forceSpcEmission !== 'boolean') {
        return res.status(400).json({ error: 'forceSpcEmission must be boolean' });
      }

      try {
        this.options.simulator.setForceSpcEmission(forceSpcEmission);
        this.broadcastState();
        res.json({
          success: true,
          forceSpcEmission: this.options.simulator.getForceSpcEmission()
        });
      } catch (error) {
        res.status(500).json({ error: `Failed to set force SPC emission: ${error}` });
      }
    });

    // API: Reset scenario time
    this.app.post('/api/scenario-reset-time', (_req: Request, res: Response) => {
      try {
        this.options.simulator.resetScenarioTime();
        this.broadcastState();
        res.json({ success: true });
      } catch (error) {
        res.status(500).json({ error: `Failed to reset scenario time: ${error}` });
      }
    });

    // API: Inject SPC event
    this.app.post('/api/inject-event', (req: Request, res: Response) => {
      const { eventType, duration, params } = req.body;

      if (!eventType) {
        return res.status(400).json({ error: 'eventType is required' });
      }

      try {
        this.options.simulator.injectEvent(
          eventType,
          duration ?? 1,
          params ?? {}
        );
        res.json({ success: true, eventType, duration: duration ?? 1 });
      } catch (error) {
        res.status(500).json({ error: `Failed to inject event: ${error}` });
      }
    });

    // API: Clear all injected events
    this.app.post('/api/clear-events', (_req: Request, res: Response) => {
      try {
        this.options.simulator.clearInjectedEvents();
        res.json({ success: true });
      } catch (error) {
        res.status(500).json({ error: `Failed to clear events: ${error}` });
      }
    });

    // API: Get OPC UA clients info
    this.app.get('/api/opcua-clients', (_req: Request, res: Response) => {
      if (!this.options.opcuaServer) {
        return res.json({ sessionCount: 0, channelCount: 0, clients: [] });
      }
      res.json(this.options.opcuaServer.getConnectedClientsInfo());
    });

    // API: Disconnect all OPC UA clients
    this.app.post('/api/disconnect-clients', (_req: Request, res: Response) => {
      if (!this.options.opcuaServer) {
        return res.status(400).json({ error: 'OPC UA server not available' });
      }

      try {
        const disconnectedCount = this.options.opcuaServer.disconnectAllClients();
        this.broadcastState();
        res.json({ success: true, disconnectedCount });
      } catch (error) {
        res.status(500).json({ error: `Failed to disconnect clients: ${error}` });
      }
    });

    // API: Toggle connection blocking mode
    this.app.post('/api/connection-blocking', (req: Request, res: Response) => {
      if (!this.options.opcuaServer) {
        return res.status(400).json({ error: 'OPC UA server not available' });
      }

      try {
        const { enabled } = req.body;
        const disconnectedCount = this.options.opcuaServer.setConnectionBlocking(enabled);
        this.broadcastState();
        res.json({
          success: true,
          enabled,
          disconnectedCount,
          message: enabled
            ? `Connection blocking enabled, ${disconnectedCount} client(s) disconnected`
            : 'Connection blocking disabled',
        });
      } catch (error) {
        res.status(500).json({ error: `Failed to set connection blocking: ${error}` });
      }
    });

    // API: Get connection blocking status
    this.app.get('/api/connection-blocking', (_req: Request, res: Response) => {
      if (!this.options.opcuaServer) {
        return res.json({ enabled: false });
      }
      res.json({ enabled: this.options.opcuaServer.isConnectionBlocked() });
    });

    // API: Reset persistence (clear saved state)
    this.app.post('/api/reset-persistence', (_req: Request, res: Response) => {
      if (!this.options.store) {
        return res.status(400).json({ error: 'Persistence store not available' });
      }

      try {
        this.options.store.clearPersistedState();
        // Also reset the state machine to NotConfigured
        this.options.stateMachine.forceState(AcquisitionStatus.NotConfigured);
        this.broadcastState();
        res.json({ success: true, message: 'Persistence cleared. Restart server to start fresh.' });
      } catch (error) {
        res.status(500).json({ error: `Failed to reset persistence: ${error}` });
      }
    });

    // API: Purge the history table (avoids a large backlog overwhelming HDA clients)
    this.app.post('/api/purge-history', (_req: Request, res: Response) => {
      if (!this.options.store) {
        return res.status(400).json({ error: 'Persistence store not available' });
      }
      try {
        const deleted = this.options.store.clearHistory();
        res.json({ success: true, deleted });
      } catch (error) {
        res.status(500).json({ error: `Failed to purge history: ${error}` });
      }
    });

    // API: écritures OPC UA reçues (données envoyées au datalogger par le superviseur)
    this.app.get('/api/datalogger-writes', (_req: Request, res: Response) => {
      if (!this.options.writeJournal) return res.status(400).json({ error: 'Journal des écritures indisponible' });
      res.json(this.options.writeJournal.getSummary());
    });

    // Détail d'un paramètre (index ≥ 1) ou de la machine (`machine` ou 0 : nœuds Station.* du NodeSet)
    this.app.get('/api/datalogger-writes/:scope', (req: Request, res: Response) => {
      if (!this.options.writeJournal) return res.status(400).json({ error: 'Journal des écritures indisponible' });
      const scope = String(req.params.scope);
      const index = scope === 'machine' ? 0 : Number(scope);
      if (!Number.isInteger(index) || index < 0) return res.status(400).json({ error: `Périmètre invalide : ${scope}` });
      res.json(this.options.writeJournal.getDetail(index));
    });

    this.app.post('/api/datalogger-writes/clear', (_req: Request, res: Response) => {
      if (!this.options.writeJournal) return res.status(400).json({ error: 'Journal des écritures indisponible' });
      this.options.writeJournal.clear();
      this.broadcastState();
      res.json({ success: true });
    });

    // API: Send station command
    this.app.post('/api/command/:cmd', (req: Request, res: Response) => {
      const { cmd } = req.params;
      const validCommands = ['configure', 'start', 'stop', 'reset'];

      if (!validCommands.includes(cmd)) {
        return res.status(400).json({ error: `Invalid command: ${cmd}` });
      }

      try {
        switch (cmd) {
          case 'configure':
            // Transition to Configuring state
            this.options.stateMachine.dispatch({ type: 'CONFIGURE' });
            // Simulate configuration process and auto-complete after short delay
            setTimeout(() => {
              this.options.stateMachine.dispatch({ type: 'CONFIGURATION_DONE' });
              this.broadcastState();
            }, 500);
            break;
          case 'start':
            this.options.stateMachine.dispatch({ type: 'START_ACQUISITION', trigger: 0 });
            break;
          case 'stop':
            this.options.stateMachine.dispatch({ type: 'STOP_ACQUISITION', trigger: 0 });
            break;
          case 'reset':
            const { resetToNotConfigured } = req.body;
            this.options.stateMachine.dispatch({
              type: 'RESET',
              resetToNotConfigured: resetToNotConfigured === true
            });
            break;
        }
        this.broadcastState();
        res.json({ success: true, command: cmd });
      } catch (error) {
        res.status(500).json({ error: `Command failed: ${error}` });
      }
    });

    // Serve dashboard HTML
    this.app.get('/', (req: Request, res: Response) => {
      res.send(this.getDashboardHTML());
    });
  }

  private setupWebSocket(): void {
    this.wss.on('connection', (ws: WebSocket) => {
      this.clients.add(ws);
      console.log(`Dashboard client connected (${this.clients.size} total)`);

      // Send initial state
      ws.send(JSON.stringify({ type: 'state', data: this.getDashboardState() }));

      ws.on('close', () => {
        this.clients.delete(ws);
        console.log(`Dashboard client disconnected (${this.clients.size} total)`);
      });

      ws.on('message', (message: string) => {
        try {
          const msg = JSON.parse(message.toString());
          if (msg.type === 'setScenario' && msg.name) {
            this.options.simulator.setScenario(msg.name);
            this.broadcastState();
          }
        } catch (e) {
          // Ignore invalid messages
        }
      });
    });
  }

  private broadcastState(): void {
    const state = this.getDashboardState();
    const message = JSON.stringify({ type: 'state', data: state });

    for (const client of this.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(message);
      }
    }
  }

  async start(): Promise<void> {
    return new Promise((resolve) => {
      this.server.listen(this.options.port, () => {
        console.log(`Dashboard available at http://localhost:${this.options.port}`);
        resolve();
      });

      // Start periodic updates
      this.updateInterval = setInterval(() => {
        this.broadcastState();
      }, 500);
    });
  }

  async stop(): Promise<void> {
    if (this.updateInterval) {
      clearInterval(this.updateInterval);
      this.updateInterval = null;
    }

    // Close all WebSocket connections with code 1001 (going away)
    for (const client of this.clients) {
      try {
        client.close(1001, 'Server shutting down');
        client.terminate(); // Force close if close() doesn't work
      } catch {
        // Ignore errors during close
      }
    }
    this.clients.clear();

    // Close WebSocket server
    await new Promise<void>((resolve) => {
      this.wss.close((err) => {
        if (err) {
          console.error('Error closing WebSocket server:', err);
        }
        resolve();
      });
    });

    // Close HTTP server with timeout
    await new Promise<void>((resolve) => {
      // Set a timeout in case server.close() hangs
      const timeout = setTimeout(() => {
        console.warn('Dashboard server close timeout, forcing...');
        resolve();
      }, 2000);

      this.server.close((err) => {
        clearTimeout(timeout);
        if (err) {
          console.error('Error closing dashboard server:', err);
        } else {
          console.log('Dashboard server stopped');
        }
        resolve();
      });
    });
  }

  private getDashboardHTML(): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>OPC UA SPC Simulator Dashboard</title>
  <script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
  <style>
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, sans-serif;
      background: #1a1a2e;
      color: #eee;
      min-height: 100vh;
      padding: 20px;
    }
    .container {
      max-width: 1400px;
      margin: 0 auto;
    }
    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 20px;
      padding-bottom: 15px;
      border-bottom: 1px solid #333;
    }
    h1 {
      font-size: 1.5rem;
      color: #4ecca3;
    }
    .uptime {
      color: #888;
      font-size: 0.9rem;
    }
    .grid {
      display: grid;
      grid-template-columns: 280px 1fr 300px;
      gap: 20px;
    }
    .sidebar-right {
      /* Right sidebar for simulation controls */
    }
    .panel {
      background: #16213e;
      border-radius: 10px;
      padding: 20px;
      margin-bottom: 20px;
    }
    .panel h2 {
      font-size: 1rem;
      color: #4ecca3;
      margin-bottom: 15px;
      padding-bottom: 10px;
      border-bottom: 1px solid #333;
    }
    .status-badge {
      display: inline-block;
      padding: 5px 12px;
      border-radius: 20px;
      font-size: 0.85rem;
      font-weight: 600;
    }
    .status-0 { background: #444; color: #aaa; }
    .status-1 { background: #2d4a3e; color: #4ecca3; }
    .status-2 { background: #1e5128; color: #4eff4e; }
    .status-3 { background: #5c3d2e; color: #ffa500; }
    .status-8 { background: #3d3d1e; color: #ffff4e; }
    .status-9 { background: #5c2e2e; color: #ff4e4e; }
    .force-spc-enabled {
      color: #4eff4e;
      font-weight: 600;
    }
    .force-spc-disabled {
      color: #888;
    }
    .info-row {
      display: flex;
      justify-content: space-between;
      padding: 8px 0;
      border-bottom: 1px solid #222;
    }
    .info-label { color: #888; }
    .info-value { font-weight: 500; }
    .commands {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
      margin-top: 15px;
    }
    button {
      background: #4ecca3;
      color: #1a1a2e;
      border: none;
      padding: 10px 15px;
      border-radius: 5px;
      cursor: pointer;
      font-weight: 600;
      transition: background-color 0.2s ease, transform 0.2s ease;
    }
    button:hover:not(:disabled) {
      background: #3db892;
      transform: translateY(-1px);
    }
    button:disabled {
      background: #333;
      color: #666;
      cursor: not-allowed;
      transform: none;
      transition: none;
    }
    button.danger {
      background: #e74c3c;
    }
    button.danger:hover:not(:disabled) {
      background: #c0392b;
    }
    select {
      width: 100%;
      padding: 10px;
      border-radius: 5px;
      border: 1px solid #333;
      background: #0f0f23;
      color: #eee;
      font-size: 1rem;
      margin-bottom: 10px;
    }
    .parameters-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
      gap: 15px;
    }
    .param-card {
      background: #0f0f23;
      border-radius: 8px;
      padding: 15px;
      border-left: 3px solid #4ecca3;
    }
    .param-card.disabled {
      opacity: 0.5;
      border-left-color: #444;
    }
    .param-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 10px;
    }
    .param-name {
      font-weight: 600;
      color: #4ecca3;
    }
    .param-index {
      color: #666;
      font-size: 0.85rem;
    }
    .param-values {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
    }
    .param-value {
      text-align: center;
      padding: 8px;
      background: #16213e;
      border-radius: 5px;
      cursor: pointer;
      transition: all 0.2s;
    }
    .param-value:hover {
      background: #1e2d4a;
      transform: scale(1.02);
    }
    .param-value-label {
      font-size: 0.75rem;
      color: #666;
      margin-bottom: 3px;
    }
    .param-value-number {
      font-size: 1.1rem;
      font-weight: 600;
      font-family: 'Courier New', monospace;
    }
    .param-unit {
      font-size: 0.8rem;
      color: #888;
      margin-left: 3px;
    }
    .scenario-info {
      background: #0f0f23;
      padding: 10px;
      border-radius: 5px;
      margin-bottom: 15px;
    }
    .scenario-name {
      font-weight: 600;
      color: #4ecca3;
    }
    .scenario-desc {
      font-size: 0.85rem;
      color: #888;
      margin-top: 5px;
    }
    .ws-status {
      display: inline-block;
      width: 10px;
      height: 10px;
      border-radius: 50%;
      margin-right: 5px;
    }
    .ws-connected { background: #4ecca3; }
    .ws-disconnected { background: #e74c3c; }
    /* Frequency sliders */
    .frequency-control {
      margin-bottom: 15px;
    }
    .frequency-control label {
      display: block;
      margin-bottom: 5px;
      color: #888;
      font-size: 0.9rem;
    }
    .frequency-control span {
      color: #4ecca3;
      font-weight: 600;
    }
    .frequency-control input[type="range"] {
      width: 100%;
      height: 6px;
      background: #0f0f23;
      border-radius: 3px;
      outline: none;
      -webkit-appearance: none;
    }
    .frequency-control input[type="range"]::-webkit-slider-thumb {
      -webkit-appearance: none;
      width: 16px;
      height: 16px;
      background: #4ecca3;
      border-radius: 50%;
      cursor: pointer;
    }
    .frequency-control input[type="range"]::-moz-range-thumb {
      width: 16px;
      height: 16px;
      background: #4ecca3;
      border-radius: 50%;
      cursor: pointer;
      border: none;
    }
    /* Limits display */
    .param-limits {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 4px;
      margin-top: 8px;
      padding: 6px;
      background: #0a0a1a;
      border-radius: 4px;
      font-size: 0.7rem;
    }
    .param-limit {
      display: flex;
      justify-content: space-between;
      color: #666;
    }
    .param-limit-value {
      color: #888;
      font-family: 'Courier New', monospace;
    }
    .param-limit.tolerance {
      color: #e74c3c;
    }
    .param-limit.control {
      color: #f39c12;
    }
    /* Sparklines */
    .param-sparklines {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
      margin-top: 8px;
    }
    .sparkline-container {
      background: #0a0a1a;
      border-radius: 4px;
      padding: 4px;
    }
    .sparkline-label {
      font-size: 0.65rem;
      color: #555;
      text-align: center;
      margin-bottom: 2px;
    }
    .sparkline {
      width: 100%;
      height: 30px;
    }
    .sparkline-sample path {
      stroke: #4ecca3;
      stroke-width: 1.5;
      fill: none;
    }
    .sparkline-eng path {
      stroke: #f39c12;
      stroke-width: 1.5;
      fill: none;
    }
    /* Scenario controls */
    .scenario-params {
      margin-top: 10px;
    }
    .scenario-param {
      margin-bottom: 10px;
    }
    .scenario-param label {
      display: block;
      font-size: 0.85rem;
      color: #888;
      margin-bottom: 3px;
    }
    .scenario-param label span {
      color: #4ecca3;
      font-weight: 600;
    }
    .scenario-param input[type="range"] {
      width: 100%;
      height: 6px;
      background: #0f0f23;
      border-radius: 3px;
      outline: none;
      -webkit-appearance: none;
    }
    .scenario-param input[type="range"]::-webkit-slider-thumb {
      -webkit-appearance: none;
      width: 14px;
      height: 14px;
      background: #4ecca3;
      border-radius: 50%;
      cursor: pointer;
    }
    /* Quick action buttons */
    .quick-actions {
      margin-top: 10px;
    }
    .quick-actions h3 {
      font-size: 0.85rem;
      color: #888;
      margin-bottom: 8px;
    }
    .action-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 6px;
    }
    .action-btn {
      padding: 6px 8px;
      font-size: 0.75rem;
      border-radius: 4px;
      font-weight: 500;
      transition: all 0.15s;
    }
    .action-btn:hover {
      transform: translateY(-1px);
    }
    .action-btn.outlier {
      background: #e74c3c;
      color: white;
    }
    .action-btn.outlier:hover {
      background: #c0392b;
    }
    .action-btn.shift {
      background: #f39c12;
      color: #1a1a2e;
    }
    .action-btn.shift:hover {
      background: #d68910;
    }
    .action-btn.control {
      background: #9b59b6;
      color: white;
    }
    .action-btn.control:hover {
      background: #8e44ad;
    }
    .action-btn.variance {
      background: #3498db;
      color: white;
    }
    .action-btn.variance:hover {
      background: #2980b9;
    }
    .action-btn.reset-btn {
      background: #2ecc71;
      color: #1a1a2e;
      grid-column: span 2;
    }
    .action-btn.reset-btn:hover {
      background: #27ae60;
    }
    .duration-control {
      margin-top: 8px;
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 0.8rem;
      color: #888;
    }
    .duration-control input {
      width: 60px;
      padding: 4px 6px;
      background: #0f0f23;
      border: 1px solid #333;
      border-radius: 4px;
      color: #eee;
      font-size: 0.8rem;
    }
    @media (max-width: 1200px) {
      .grid {
        grid-template-columns: 280px 1fr;
      }
      .sidebar-right {
        grid-column: 1 / -1;
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 20px;
      }
      .sidebar-right .panel {
        margin-bottom: 0;
      }
    }
    @media (max-width: 900px) {
      .grid {
        grid-template-columns: 1fr;
      }
      .sidebar-right {
        grid-template-columns: 1fr;
      }
      .modal {
        left: 20px;
        top: 20px;
        right: 20px;
        bottom: 20px;
      }
    }
    /* Toggle switch styles */
    .toggle-container {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 10px 0;
      border-bottom: 1px solid #222;
    }
    .toggle-label {
      color: #888;
      font-size: 0.9rem;
    }
    .toggle-switch {
      position: relative;
      width: 50px;
      height: 26px;
    }
    .toggle-switch input {
      opacity: 0;
      width: 0;
      height: 0;
    }
    .toggle-slider {
      position: absolute;
      cursor: pointer;
      top: 0;
      left: 0;
      right: 0;
      bottom: 0;
      background-color: #333;
      transition: 0.3s;
      border-radius: 26px;
    }
    .toggle-slider:before {
      position: absolute;
      content: "";
      height: 20px;
      width: 20px;
      left: 3px;
      bottom: 3px;
      background-color: #888;
      transition: 0.3s;
      border-radius: 50%;
    }
    .toggle-switch input:checked + .toggle-slider {
      background-color: #e74c3c;
    }
    .toggle-switch input:checked + .toggle-slider:before {
      transform: translateX(24px);
      background-color: white;
    }
    .blocking-active {
      color: #e74c3c;
      font-weight: 600;
    }
    /* Modal styles - non-blocking overlay, draggable */
    .modal {
      display: none;
      position: fixed;
      z-index: 1000;
      /* Position to the right of sidebar (320px + gap) */
      left: 340px;
      top: 20px;
      right: 20px;
      bottom: 20px;
      pointer-events: none;
    }
    .modal.show {
      display: flex;
      align-items: flex-start;
      justify-content: center;
    }
    .modal-content {
      background: #16213e;
      border-radius: 10px;
      padding: 20px;
      width: 100%;
      max-width: 900px;
      max-height: calc(100vh - 40px);
      position: absolute;
      pointer-events: auto;
      box-shadow: 0 10px 40px rgba(0,0,0,0.5);
      overflow: hidden;
      cursor: default;
    }
    .modal-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 15px;
      padding-bottom: 10px;
      border-bottom: 1px solid #333;
      cursor: move;
      user-select: none;
    }
    .modal-header:active {
      cursor: grabbing;
    }
    .modal-title {
      font-size: 1.2rem;
      color: #4ecca3;
    }
    .modal-close {
      background: none;
      border: none;
      color: #888;
      font-size: 1.5rem;
      cursor: pointer;
      padding: 0;
    }
    .modal-close:hover {
      color: #fff;
      background: none;
      transform: none;
    }
    .chart-container {
      position: relative;
      height: 400px;
    }
    /* Données reçues du superviseur (écritures OPC UA) */
    .dlw-btn {
      padding: 1px 7px;
      margin-left: auto;
      margin-right: 8px;
      font-size: 0.7rem;
      font-weight: 700;
      border-radius: 10px;
      border: 1px solid #444;
      background: #16213e;
      color: #666;
      cursor: pointer;
      line-height: 1.5;
    }
    .writes-table td.writes-group { color: #4ecca3; font-weight: 700; padding-top: 8px; border-bottom: 1px solid #333; }
    .dlw-btn:hover { transform: none; filter: brightness(1.3); }
    .dlw-none { color: #666; border-color: #444; }
    .dlw-warn { color: #f39c12; border-color: #f39c12; }
    .dlw-ok { color: #4ecca3; border-color: #4ecca3; }
    .dlw-error { color: #fff; border-color: #e74c3c; background: #e74c3c; }
    .writes-help-btn {
      margin-left: auto;
      margin-right: 10px;
      width: 24px;
      height: 24px;
      padding: 0;
      border-radius: 50%;
      border: 1px solid #4ecca3;
      background: none;
      color: #4ecca3;
      font-weight: 700;
      font-size: 0.85rem;
      line-height: 1;
      cursor: pointer;
    }
    .writes-help-btn:hover, .writes-help-btn.active { background: #4ecca3; color: #16213e; transform: none; }
    .writes-help {
      font-size: 0.8rem;
      color: #ccc;
      line-height: 1.6;
      background: #0f1a30;
      border: 1px solid #2a3a5a;
      border-radius: 6px;
      padding: 8px 12px;
      margin-bottom: 10px;
    }
    .writes-help ul { margin: 4px 0 0; padding-left: 18px; }
    .writes-help code { color: #4ecca3; }
    .writes-content {
      max-width: 1100px;
      overflow-y: auto;
    }
    .writes-info {
      font-size: 0.8rem;
      color: #888;
      margin-bottom: 10px;
      line-height: 1.6;
    }
    .writes-section {
      margin: 14px 0 6px;
      font-size: 0.85rem;
      color: #4ecca3;
      font-weight: 600;
    }
    .writes-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.78rem;
    }
    .writes-table th {
      text-align: left;
      color: #666;
      font-weight: 500;
      padding: 4px 6px;
      border-bottom: 1px solid #333;
      white-space: nowrap;
    }
    .writes-table td {
      padding: 4px 6px;
      border-bottom: 1px solid #222;
      color: #ccc;
      vertical-align: top;
      word-break: break-all;
    }
    .writes-table td.mono { font-family: Consolas, monospace; }
    .writes-table td.nowrap { white-space: nowrap; word-break: normal; width: 1%; }
    .writes-table tr.refused td { color: #e74c3c; }
    .writes-empty { color: #666; font-size: 0.8rem; padding: 6px; }
    .wst { padding: 1px 6px; border-radius: 3px; font-size: 0.72rem; white-space: nowrap; }
    .wst-ok { background: rgba(78, 204, 163, 0.15); color: #4ecca3; }
    .wst-refused { background: #e74c3c; color: #fff; }
    .wst-optional { background: #222; color: #777; }
    .wst-stale { background: rgba(243, 156, 18, 0.2); color: #f39c12; }
    .wst-missing { background: rgba(243, 156, 18, 0.2); color: #f39c12; }
    .writes-history { max-height: 300px; overflow-y: auto; }
    .chart-info {
      display: flex;
      justify-content: space-between;
      margin-top: 15px;
      padding: 10px;
      background: #0f0f23;
      border-radius: 5px;
    }
    .chart-stat {
      text-align: center;
    }
    .chart-stat-label {
      font-size: 0.75rem;
      color: #666;
    }
    .chart-stat-value {
      font-size: 1.1rem;
      font-weight: 600;
      color: #4ecca3;
    }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <h1><span class="ws-status ws-disconnected" id="wsStatus"></span><span id="dashTitle">OPC UA SPC Simulator</span></h1>
      <span style="display: flex; align-items: center; gap: 12px;">
        <span class="uptime" id="uptime">Uptime: --</span>
      </span>
    </header>

    <div class="grid">
      <!-- Left sidebar: Machine controls -->
      <div class="sidebar">
        <div class="panel" id="panelStation">
          <h2 style="display: flex; align-items: center; gap: 10px;">Machine
            <button class="dlw-btn dlw-none" id="pdw-0" onclick="openWritesModal(0)" style="margin: 0 0 0 auto;"
              title="Données reçues du superviseur pour la machine (Station.* et Station.Context.*)">DL</button>
          </h2>
          <div class="info-row">
            <span class="info-label">Status</span>
            <span class="status-badge status-0" id="statusBadge">--</span>
          </div>
          <div class="info-row">
            <span class="info-label">Started At</span>
            <span class="info-value" id="startedAt">--</span>
          </div>
          <div class="info-row">
            <span class="info-label">Stopped At</span>
            <span class="info-value" id="stoppedAt">--</span>
          </div>
          <div class="info-row">
            <label style="display: flex; align-items: center; gap: 8px; cursor: pointer; color: #888;">
              <input type="checkbox" id="resetToNotConfiguredCheck" style="cursor: pointer; width: 16px; height: 16px;">
              <span>Reset to Not Configured</span>
            </label>
          </div>
          <div class="commands">
            <button id="btnConfigure" onclick="sendCommand('configure')">Configure</button>
            <button id="btnStart" onclick="sendCommand('start')">Start</button>
            <button id="btnStop" onclick="sendCommand('stop')" class="danger">Stop</button>
            <button id="btnReset" onclick="sendCommand('reset')">Reset</button>
          </div>
          <div class="info-row" style="margin-top: 10px;">
            <label style="display: flex; align-items: center; gap: 8px; cursor: pointer; color: #888;">
              <input type="checkbox" id="heartbeatSimCheck" checked onchange="toggleHeartbeatSimulation(this.checked)" style="cursor: pointer; width: 16px; height: 16px;">
              <span>Simulate Heartbeat</span>
            </label>
          </div>
          <div class="frequency-control" style="margin-top: 10px;">
            <label style="color: #888;">Storage Fill: <span id="storageFillValue">--</span>%</label>
            <input type="range" id="storageFillSlider" min="0" max="100" step="1" value="50"
              onmousedown="storageFillSliderActive = true" ontouchstart="storageFillSliderActive = true"
              onmouseup="storageFillSliderActive = false; setStorageFill(this.value)"
              ontouchend="storageFillSliderActive = false; setStorageFill(this.value)"
              oninput="document.getElementById('storageFillValue').textContent = this.value">
          </div>
        </div>

        <div class="panel">
          <h2>Update Frequencies</h2>
          <div class="frequency-control">
            <label>SPC Sample: <span id="spcFreqValue">5</span>s</label>
            <input type="range" id="spcFreqSlider" min="1" max="30" step="1" value="5"
              onmousedown="spcSliderActive = true" ontouchstart="spcSliderActive = true"
              onmouseup="spcSliderActive = false; setFrequency('spc', this.value * 1000)"
              ontouchend="spcSliderActive = false; setFrequency('spc', this.value * 1000)"
              oninput="document.getElementById('spcFreqValue').textContent = this.value">
          </div>
          <div class="frequency-control">
            <label>EngValue: <span id="engFreqValue">100</span>ms</label>
            <input type="range" id="engFreqSlider" min="100" max="10000" step="100" value="100"
              onmousedown="engSliderActive = true" ontouchstart="engSliderActive = true"
              onmouseup="engSliderActive = false; setFrequency('eng', this.value)"
              ontouchend="engSliderActive = false; setFrequency('eng', this.value)"
              oninput="document.getElementById('engFreqValue').textContent = this.value">
          </div>
        </div>

        <div class="panel" id="panelSpcEmission">
          <h2>SPC Emission Control</h2>
          <div class="info-row">
            <span class="info-label">Force SPC Emission</span>
            <span class="info-value" id="forceSpcStatus">--</span>
          </div>
          <div style="margin-top: 10px; font-size: 0.85rem; color: #888; line-height: 1.4;">
            When enabled, SPC samples (SampleValue/SampleIndex) are emitted continuously, regardless of acquisition state.
          </div>
          <button id="btnToggleForceSpc" onclick="toggleForceSpcEmission()"
                  style="width: 100%; margin-top: 10px;">
            Toggle Force SPC
          </button>
        </div>

        <div class="panel">
          <h2>OPC UA Clients</h2>
          <div class="toggle-container">
            <span class="toggle-label" id="blockingLabel">Block Connections</span>
            <label class="toggle-switch">
              <input type="checkbox" id="blockingToggle" onchange="toggleConnectionBlocking(this.checked)">
              <span class="toggle-slider"></span>
            </label>
          </div>
          <div class="info-row">
            <span class="info-label">Sessions</span>
            <span class="info-value" id="sessionCount">0</span>
          </div>
          <div class="info-row">
            <span class="info-label">Channels</span>
            <span class="info-value" id="channelCount">0</span>
          </div>
          <div id="clientsList" style="margin-top: 10px; font-size: 0.85rem; max-height: 120px; overflow-y: auto;"></div>
          <button onclick="disconnectClients()" class="danger" style="width: 100%; margin-top: 10px;">Disconnect All</button>
          <button onclick="resetPersistence()" style="width: 100%; margin-top: 10px; background: #555;">Reset Persistence</button>
        </div>
      </div>

      <!-- Main content: Parameters -->
      <div class="main">
        <div class="panel">
          <h2>Parameters</h2>
          <div class="parameters-grid" id="parametersGrid">
            <!-- Parameters will be rendered here -->
          </div>
        </div>
      </div>

      <!-- Right sidebar: Simulation controls -->
      <div class="sidebar-right">
        <div class="panel">
          <h2>Simulation Scenario</h2>
          <div class="scenario-info">
            <div class="scenario-name" id="scenarioName">--</div>
            <div class="scenario-desc" id="scenarioDesc">--</div>
          </div>
          <select id="scenarioSelect" onchange="changeScenario(this.value)">
            <option value="">Select scenario...</option>
          </select>
          <div class="scenario-params" id="scenarioParams">
            <!-- Scenario parameters will be rendered here -->
          </div>
          <button onclick="resetScenarioTime()" style="width:100%; margin-top:10px; background:#555;">Reset Timer</button>
        </div>

        <div class="panel" id="panelSpcEvents">
          <h2>SPC Events</h2>
          <div class="quick-actions">
            <h3>Outliers</h3>
            <div class="action-grid">
              <button class="action-btn outlier" onclick="injectEvent('outlier_high')">Haut</button>
              <button class="action-btn outlier" onclick="injectEvent('outlier_low')">Bas</button>
              <button class="action-btn outlier" onclick="injectEvent('outlier_random')">Aléatoire</button>
              <button class="action-btn outlier" onclick="injectEvent('outlier_random', getEventDuration())">Série</button>
            </div>
          </div>
          <div class="quick-actions">
            <h3>Shifts</h3>
            <div class="action-grid">
              <button class="action-btn shift" onclick="injectEvent('shift_up', getEventDuration())">Haut</button>
              <button class="action-btn shift" onclick="injectEvent('shift_down', getEventDuration())">Bas</button>
              <button class="action-btn shift" onclick="injectEvent('trend_spike')">Spike</button>
            </div>
          </div>
          <div class="quick-actions">
            <h3>Contrôle</h3>
            <div class="action-grid">
              <button class="action-btn control" onclick="injectEvent('near_ucl', getEventDuration())">~UCL</button>
              <button class="action-btn control" onclick="injectEvent('near_lcl', getEventDuration())">~LCL</button>
              <button class="action-btn control" onclick="injectEvent('above_ucl', getEventDuration())">&gt;UCL</button>
              <button class="action-btn control" onclick="injectEvent('below_lcl', getEventDuration())">&lt;LCL</button>
            </div>
          </div>
          <div class="quick-actions">
            <h3>Autres</h3>
            <div class="action-grid">
              <button class="action-btn variance" onclick="injectEvent('high_variance', getEventDuration())">Variance</button>
              <button class="action-btn variance" onclick="injectEvent('at_target', getEventDuration())">Cible</button>
              <button class="action-btn reset-btn" onclick="clearEvents()">Annuler</button>
            </div>
          </div>
          <div class="duration-control">
            <label>Durée:</label>
            <input type="number" id="eventDuration" value="5" min="1" max="50">
            <span>samples</span>
          </div>
        </div>

        <div class="panel" id="panelDatabase">
          <h2>Base de données</h2>
          <button class="action-btn reset-btn" style="width:100%;" onclick="purgeHistory()">Purger l'historique</button>
          <p style="font-size:11px; color:#888; margin-top:8px; line-height:1.4;">
            Vide la table d'historique (SampleValue/SampleIndex). Évite qu'un gros backlog sature
            les lectures OPC UA (HistoryRead). Irréversible.
          </p>
        </div>
      </div>
    </div>
  </div>

  <!-- Chart Modal -->
  <div id="chartModal" class="modal">
    <div class="modal-content">
      <div class="modal-header">
        <h3 class="modal-title" id="chartTitle">Parameter Chart</h3>
        <button class="modal-close" onclick="closeChartModal()">&times;</button>
      </div>
      <div class="chart-container">
        <canvas id="chartCanvas"></canvas>
      </div>
      <div class="chart-info">
        <div class="chart-stat">
          <div class="chart-stat-label">Current</div>
          <div class="chart-stat-value" id="chartCurrent">--</div>
        </div>
        <div class="chart-stat">
          <div class="chart-stat-label">Min</div>
          <div class="chart-stat-value" id="chartMin">--</div>
        </div>
        <div class="chart-stat">
          <div class="chart-stat-label">Max</div>
          <div class="chart-stat-value" id="chartMax">--</div>
        </div>
        <div class="chart-stat">
          <div class="chart-stat-label">Avg</div>
          <div class="chart-stat-value" id="chartAvg">--</div>
        </div>
      </div>
    </div>
  </div>

  <!-- Données reçues du superviseur (écritures OPC UA), par paramètre -->
  <div id="writesModal" class="modal">
    <div class="modal-content writes-content">
      <div class="modal-header">
        <h3 class="modal-title" id="writesTitle">Données reçues</h3>
        <button class="writes-help-btn" onclick="toggleWritesHelp()" title="Aide : lecture de cette fenêtre">?</button>
        <button class="modal-close" onclick="closeWritesModal()">&times;</button>
      </div>
      <div id="writesHelp" class="writes-help" hidden>
        <b>Ce que montre cette fenêtre</b> : les écritures OPC UA reçues du superviseur (datalogger_manager) pour ce paramètre ou pour la machine.
        <ul>
          <li><b>Nœud</b> : variable OPC UA inscriptible. Liste lue dans le NodeSet passé par <code>--expected-nodes</code> (AccessLevel), sinon liste intégrée au simulateur.</li>
          <li><b>Donnée</b> : libellé de la donnée de gamme que le superviseur écrit dans ce nœud, avec sa clé entre parenthèses. Vide : rien côté superviseur n’alimente ce nœud, il reste « Non reçu ».</li>
          <li><b>Valeur reçue</b> : dernière valeur écrite et son type ; <b>Valeur du nœud</b> : valeur actuelle dans le simulateur.</li>
          <li><b>État</b> : <span class="wst wst-ok">Reçu</span> écrit ; « Non reçu » jamais écrit (neutre) ; « Non renvoyé au dernier Configure » écrit avant, absent du dernier envoi ; <span class="wst wst-refused">Refusé</span> écriture rejetée par le simulateur.</li>
          <li><b>Badge DL</b> : vert sans anomalie, orange un nœud non renvoyé, rouge au moins un refus, gris rien reçu.</li>
        </ul>
      </div>
      <div id="writesBody"></div>
      <div style="display: flex; gap: 10px; margin-top: 14px;">
        <button onclick="clearWritesJournal()" style="background: #555;">Vider le journal</button>
        <button onclick="closeWritesModal()" style="margin-left: auto;">Fermer</button>
      </div>
    </div>
  </div>

  <script>
    let ws = null;
    let state = null;
    let chart = null;
    let chartData = { labels: [], values: [] };
    let currentChartParam = null;
    let currentChartType = null; // 'sample' or 'eng'
    let currentChartLimits = null; // Store limits for current chart { usl, lsl, ucl, lcl, target }
    let lastSampleIndex = null; // Track last sample index to detect new SPC samples
    const MAX_CHART_POINTS = 60;

    // Track slider interaction to prevent updates while dragging
    let spcSliderActive = false;
    let engSliderActive = false;
    let storageFillSliderActive = false;

    // Sparkline data storage - keyed by parameter index
    const sparklineData = new Map(); // Map<index, { sample: number[], eng: number[], lastSampleIndex: number }>
    const SPARKLINE_POINTS = 200; // Show last 200 consecutive samples

    function formatTime(date) {
      if (!date) return '--';
      return new Date(date).toLocaleTimeString();
    }

    function formatUptime(seconds) {
      const h = Math.floor(seconds / 3600);
      const m = Math.floor((seconds % 3600) / 60);
      const s = Math.floor(seconds % 60);
      return \`\${h}h \${m}m \${s}s\`;
    }

    function formatNumber(num, decimals = 2) {
      return num.toFixed(decimals);
    }

    // Generate SVG path for sparkline
    function generateSparklinePath(values, width, height) {
      if (!values || values.length < 2) return '';
      const min = Math.min(...values);
      const max = Math.max(...values);
      const range = max - min || 1;
      const padding = 2;
      const effectiveHeight = height - padding * 2;
      const effectiveWidth = width - padding * 2;

      const points = values.map((v, i) => {
        const x = padding + (i / (values.length - 1)) * effectiveWidth;
        const y = padding + effectiveHeight - ((v - min) / range) * effectiveHeight;
        return \`\${x.toFixed(1)},\${y.toFixed(1)}\`;
      });

      return 'M' + points.join('L');
    }

    // Update sparkline data for a parameter
    function updateSparklineData(param) {
      if (!sparklineData.has(param.index)) {
        sparklineData.set(param.index, { sample: [], eng: [], lastSampleIndex: -1 });
      }

      const data = sparklineData.get(param.index);

      // Always update EngValue sparkline
      data.eng.push(param.engValue);
      if (data.eng.length > SPARKLINE_POINTS) data.eng.shift();

      // Update SampleValue sparkline only when sampleIndex changes
      if (data.lastSampleIndex !== param.sampleIndex) {
        data.sample.push(param.sampleValue);
        if (data.sample.length > SPARKLINE_POINTS) data.sample.shift();
        data.lastSampleIndex = param.sampleIndex;
      }
    }

    // Render sparkline SVG
    function renderSparkline(paramIndex, type) {
      const data = sparklineData.get(paramIndex);
      if (!data) return '';
      const values = type === 'sample' ? data.sample : data.eng;
      const path = generateSparklinePath(values, 100, 30);
      return path;
    }

    // Render the "Force Quality" control (checkbox + quality selector) for a parameter card
    function qualityControlHtml(p, qualityOptions) {
      const forced = p.qualityOverride !== null;
      const opts = (qualityOptions || []).map(q => {
        const selected = (p.qualityOverride === q || (p.qualityOverride === null && q === 'Bad')) ? 'selected' : '';
        return \`<option value="\${q}" \${selected}>\${q}</option>\`;
      }).join('');
      return \`
        <div style="margin-top: 8px; display: flex; align-items: center; gap: 6px;">
          <label style="color: #888; font-size: 0.78rem; display: flex; align-items: center; gap: 4px; cursor: pointer; white-space: nowrap;">
            <input type="checkbox" id="pqc-\${p.index}" \${forced ? 'checked' : ''}
              onchange="toggleQualityOverride(\${p.index}, this.checked)"
              style="cursor: pointer; width: 13px; height: 13px;">
            Force Quality
          </label>
          <select id="pqs-\${p.index}" \${forced ? '' : 'disabled'}
            onchange="setQualityOverride(\${p.index}, this.value)"
            style="flex: 1; min-width: 0; padding: 3px 6px; border-radius: 4px; border: 1px solid \${forced ? '#e74c3c' : '#333'}; background: #0f0f23; color: \${forced ? '#eee' : '#666'}; font-size: 0.78rem;">
            \${opts}
          </select>
        </div>
      \`;
    }

    function openChartModal(paramIndex, paramName, valueType, unit, limits) {
      currentChartParam = paramIndex;
      currentChartType = valueType;
      currentChartLimits = limits || null;
      chartData = { labels: [], values: [] };
      lastSampleIndex = null; // Reset sample index tracking

      const typeLabel = valueType === 'sample' ? 'SampleValue' : 'EngValue';
      document.getElementById('chartTitle').textContent = \`\${paramName} - \${typeLabel} (\${unit})\`;

      // Reset modal position before showing
      const mc = document.querySelector('.modal-content');
      if (mc) {
        mc.style.left = '';
        mc.style.top = '20px';
        mc.style.right = '';
        mc.style.transform = '';
      }

      document.getElementById('chartModal').classList.add('show');

      // Initialize chart
      const ctx = document.getElementById('chartCanvas').getContext('2d');
      if (chart) chart.destroy();

      const borderColor = valueType === 'sample' ? '#4ecca3' : '#f39c12';
      const bgColor = valueType === 'sample' ? 'rgba(78, 204, 163, 0.1)' : 'rgba(243, 156, 18, 0.1)';

      // Create datasets array with main data line
      const datasets = [{
        label: typeLabel,
        data: [],
        borderColor: borderColor,
        backgroundColor: bgColor,
        borderWidth: 2,
        fill: true,
        tension: 0.3,
        pointRadius: 2,
        order: 0
      }];

      // Add limit lines if limits are provided
      if (limits) {
        // USL - Upper Specification Limit (red dashed)
        datasets.push({
          label: 'USL',
          data: [],
          borderColor: '#e74c3c',
          borderWidth: 2,
          borderDash: [5, 5],
          pointRadius: 0,
          fill: false,
          order: 1
        });
        // LSL - Lower Specification Limit (red dashed)
        datasets.push({
          label: 'LSL',
          data: [],
          borderColor: '#e74c3c',
          borderWidth: 2,
          borderDash: [5, 5],
          pointRadius: 0,
          fill: false,
          order: 1
        });
        // UCL - Upper Control Limit (orange dotted)
        datasets.push({
          label: 'UCL',
          data: [],
          borderColor: '#f39c12',
          borderWidth: 1.5,
          borderDash: [2, 2],
          pointRadius: 0,
          fill: false,
          order: 2
        });
        // LCL - Lower Control Limit (orange dotted)
        datasets.push({
          label: 'LCL',
          data: [],
          borderColor: '#f39c12',
          borderWidth: 1.5,
          borderDash: [2, 2],
          pointRadius: 0,
          fill: false,
          order: 2
        });
        // Target/CL - Center Line (green dotted)
        datasets.push({
          label: 'Target',
          data: [],
          borderColor: '#2ecc71',
          borderWidth: 1,
          borderDash: [8, 4],
          pointRadius: 0,
          fill: false,
          order: 3
        });
      }

      chart = new Chart(ctx, {
        type: 'line',
        data: {
          labels: [],
          datasets: datasets
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: { duration: 0 },
          scales: {
            x: {
              grid: { color: '#333' },
              ticks: { color: '#888', maxRotation: 0 }
            },
            y: {
              grid: { color: '#333' },
              ticks: { color: '#888' },
              // Set min/max based on limits with some padding
              suggestedMin: limits ? limits.lsl - (limits.usl - limits.lsl) * 0.1 : undefined,
              suggestedMax: limits ? limits.usl + (limits.usl - limits.lsl) * 0.1 : undefined
            }
          },
          plugins: {
            legend: {
              display: !!limits,
              position: 'top',
              labels: {
                color: '#888',
                boxWidth: 20,
                padding: 10,
                font: { size: 10 }
              }
            }
          }
        }
      });
    }

    function closeChartModal() {
      document.getElementById('chartModal').classList.remove('show');
      currentChartParam = null;
      currentChartType = null;
      currentChartLimits = null;
      if (chart) {
        chart.destroy();
        chart = null;
      }
    }

    function updateChartData(param) {
      if (!chart || currentChartParam !== param.index) return;

      const value = currentChartType === 'sample' ? param.sampleValue : param.engValue;

      // For SampleValue chart, only add point when sampleIndex changes (new SPC sample)
      if (currentChartType === 'sample') {
        if (lastSampleIndex === param.sampleIndex) {
          // No new sample, just update the current value display
          document.getElementById('chartCurrent').textContent = formatNumber(value);
          return;
        }
        lastSampleIndex = param.sampleIndex;
      }

      const now = new Date().toLocaleTimeString();

      chartData.labels.push(now);
      chartData.values.push(value);

      // Keep only last MAX_CHART_POINTS points
      if (chartData.labels.length > MAX_CHART_POINTS) {
        chartData.labels.shift();
        chartData.values.shift();
      }

      chart.data.labels = chartData.labels;
      chart.data.datasets[0].data = chartData.values;

      // Update limit lines data if limits exist
      if (currentChartLimits && chart.data.datasets.length > 1) {
        const numPoints = chartData.labels.length;
        chart.data.datasets[1].data = Array(numPoints).fill(currentChartLimits.usl); // USL
        chart.data.datasets[2].data = Array(numPoints).fill(currentChartLimits.lsl); // LSL
        chart.data.datasets[3].data = Array(numPoints).fill(currentChartLimits.ucl); // UCL
        chart.data.datasets[4].data = Array(numPoints).fill(currentChartLimits.lcl); // LCL
        chart.data.datasets[5].data = Array(numPoints).fill(currentChartLimits.target); // Target
      }

      chart.update('none');

      // Update stats
      const current = value;
      const min = Math.min(...chartData.values);
      const max = Math.max(...chartData.values);
      const avg = chartData.values.reduce((a, b) => a + b, 0) / chartData.values.length;

      document.getElementById('chartCurrent').textContent = formatNumber(current);
      document.getElementById('chartMin').textContent = formatNumber(min);
      document.getElementById('chartMax').textContent = formatNumber(max);
      document.getElementById('chartAvg').textContent = formatNumber(avg);
    }

    let nodesetModeInitialized = false;

    function updateUI(data) {
      state = data;

      // Handle NodeSet mode: hide irrelevant panels
      if (data.nodesetMode && !nodesetModeInitialized) {
        nodesetModeInitialized = true;
        document.getElementById('dashTitle').textContent = 'OPC UA NodeSet Simulator (EngValue)';
        const hide = id => { const el = document.getElementById(id); if (el) el.style.display = 'none'; };
        hide('panelStation');
        hide('panelSpcEmission');
        hide('panelSpcEvents');
      }

      // Update status (skip in NodeSet mode since panel is hidden)
      if (!data.nodesetMode) {
        const statusBadge = document.getElementById('statusBadge');
        statusBadge.textContent = data.stationState.statusName;
        statusBadge.className = 'status-badge status-' + data.stationState.status;

        // Update times
        document.getElementById('startedAt').textContent = formatTime(data.stationState.startedAt);
        document.getElementById('stoppedAt').textContent = formatTime(data.stationState.stoppedAt);
      }
      document.getElementById('uptime').textContent = 'Uptime: ' + formatUptime(data.uptime);

      // Update scenario
      document.getElementById('scenarioName').textContent = data.scenario.name;
      document.getElementById('scenarioDesc').textContent = data.scenario.description;

      // Update scenario parameters
      updateScenarioParams(data.scenario.paramDefs, data.scenario.params);

      // Update scenario select
      const select = document.getElementById('scenarioSelect');
      if (select.options.length <= 1) {
        data.availableScenarios.forEach(s => {
          const opt = document.createElement('option');
          opt.value = s.name;
          opt.textContent = s.name + ' - ' + s.description;
          select.appendChild(opt);
        });
      }
      select.value = data.scenario.name;

      // Update command buttons (skip in NodeSet mode)
      if (!data.nodesetMode) {
        const status = data.stationState.status;
        document.getElementById('btnConfigure').disabled = status !== 0;
        document.getElementById('btnStart').disabled = status !== 1 && status !== 3;
        document.getElementById('btnStop').disabled = status !== 2;
        document.getElementById('btnReset').disabled = status !== 3;
      }

      // Update frequency sliders (skip if user is dragging)
      if (data.frequencies) {
        if (!spcSliderActive) {
          const spcSeconds = Math.round(data.frequencies.spcFrequency / 1000);
          document.getElementById('spcFreqValue').textContent = spcSeconds;
          document.getElementById('spcFreqSlider').value = spcSeconds;
        }
        if (!engSliderActive) {
          document.getElementById('engFreqValue').textContent = data.frequencies.engFrequency;
          document.getElementById('engFreqSlider').value = data.frequencies.engFrequency;
        }
      }

      // Update force SPC emission status
      if (typeof data.forceSpcEmission !== 'undefined') {
        const forceSpcStatus = document.getElementById('forceSpcStatus');
        const forceSpcBtn = document.getElementById('btnToggleForceSpc');

        if (data.forceSpcEmission) {
          forceSpcStatus.textContent = 'ENABLED';
          forceSpcStatus.className = 'info-value force-spc-enabled';
          forceSpcBtn.textContent = 'Disable Force SPC';
          forceSpcBtn.style.background = '#e74c3c';
        } else {
          forceSpcStatus.textContent = 'Disabled';
          forceSpcStatus.className = 'info-value force-spc-disabled';
          forceSpcBtn.textContent = 'Enable Force SPC';
          forceSpcBtn.style.background = '#4ecca3';
        }
      }

      // Update heartbeat simulation checkbox
      if (typeof data.heartbeatSimulationEnabled !== 'undefined') {
        const heartbeatCheck = document.getElementById('heartbeatSimCheck');
        if (heartbeatCheck) {
          heartbeatCheck.checked = data.heartbeatSimulationEnabled;
        }
      }

      // Update storage fill slider (skip if user is dragging)
      if (!storageFillSliderActive && data.storageFillOverride !== undefined) {
        const val = data.storageFillOverride !== null ? data.storageFillOverride : '--';
        document.getElementById('storageFillValue').textContent = val;
        if (data.storageFillOverride !== null) {
          document.getElementById('storageFillSlider').value = data.storageFillOverride;
        }
      }



      // Update parameters and sparkline data
      data.parameters.forEach(p => updateSparklineData(p));

      const grid = document.getElementById('parametersGrid');

      if (grid.children.length !== data.parameters.length) {
        // Full initial render (first load or parameter count change)
        grid.innerHTML = data.parameters.map(p => {
          const limitsJson = JSON.stringify({ usl: p.usl, lsl: p.lsl, ucl: p.ucl, lcl: p.lcl, target: p.target }).replace(/"/g, '&quot;');

          // NodeSet mode: simplified card with only EngValue
          if (data.nodesetMode) {
            return \`
            <div class="param-card" id="pcard-\${p.index}">
              <div class="param-header">
                <span class="param-name">\${p.name}</span>
                \${writesBadgeHtml(p, data.writes)}
                <span class="param-index">#\${p.index}</span>
              </div>
              <div class="param-values" style="grid-template-columns: 1fr;">
                <div class="param-value" onclick="openChartModal(\${p.index}, '\${p.name}', 'eng', '\${p.unit}', \${limitsJson})" title="Click to view chart">
                  <div class="param-value-label">EngValue</div>
                  <div class="param-value-number" id="pev-\${p.index}">\${formatNumber(p.engValue)}<span class="param-unit">\${p.unit}</span></div>
                </div>
              </div>
              <div class="param-sparklines" style="grid-template-columns: 1fr;">
                <div class="sparkline-container" onclick="openChartModal(\${p.index}, '\${p.name}', 'eng', '\${p.unit}', \${limitsJson})" title="Click to view chart">
                  <div class="sparkline-label">EngValue</div>
                  <svg class="sparkline sparkline-eng" viewBox="0 0 100 30" preserveAspectRatio="none">
                    <path id="pes-\${p.index}" d="\${renderSparkline(p.index, 'eng')}"/>
                  </svg>
                </div>
              </div>
              <div id="pfi-\${p.index}" style="text-align: center; margin-top: 8px; color: #666; font-size: 0.8rem;">
                Target: \${formatNumber(p.target)} \${p.unit}
              </div>
              <div class="param-limits">
                <div class="param-limit tolerance"><span>LSL</span><span class="param-limit-value">\${formatNumber(p.lsl)}</span></div>
                <div class="param-limit tolerance"><span>USL</span><span class="param-limit-value">\${formatNumber(p.usl)}</span></div>
                <div class="param-limit control"><span>LCL</span><span class="param-limit-value">\${formatNumber(p.lcl)}</span></div>
                <div class="param-limit control"><span>UCL</span><span class="param-limit-value">\${formatNumber(p.ucl)}</span></div>
              </div>
              \${qualityControlHtml(p, data.qualityOptions)}
            </div>
            \`;
          }

          return \`
          <div class="param-card \${p.enabled ? '' : 'disabled'}" id="pcard-\${p.index}">
            <div class="param-header">
              <span class="param-name">\${p.name}</span>
              \${writesBadgeHtml(p, data.writes)}
              <span class="param-index">P\${String(p.index).padStart(2, '0')}</span>
            </div>
            <div class="param-values">
              <div class="param-value" onclick="openChartModal(\${p.index}, '\${p.name}', 'sample', '\${p.unit}', \${limitsJson})" title="Click to view chart">
                <div class="param-value-label">Sample Value</div>
                <div class="param-value-number" id="psv-\${p.index}">\${formatNumber(p.sampleValue)}<span class="param-unit">\${p.unit}</span></div>
              </div>
              <div class="param-value" onclick="openChartModal(\${p.index}, '\${p.name}', 'eng', '\${p.unit}', \${limitsJson})" title="Click to view chart">
                <div class="param-value-label">Eng Value</div>
                <div class="param-value-number" id="pev-\${p.index}">\${formatNumber(p.engValue)}<span class="param-unit">\${p.unit}</span></div>
              </div>
            </div>
            <div class="param-sparklines">
              <div class="sparkline-container" onclick="openChartModal(\${p.index}, '\${p.name}', 'sample', '\${p.unit}', \${limitsJson})" title="Click to view chart">
                <div class="sparkline-label">SampleValue</div>
                <svg class="sparkline sparkline-sample" viewBox="0 0 100 30" preserveAspectRatio="none">
                  <path id="pss-\${p.index}" d="\${renderSparkline(p.index, 'sample')}"/>
                </svg>
              </div>
              <div class="sparkline-container" onclick="openChartModal(\${p.index}, '\${p.name}', 'eng', '\${p.unit}', \${limitsJson})" title="Click to view chart">
                <div class="sparkline-label">EngValue</div>
                <svg class="sparkline sparkline-eng" viewBox="0 0 100 30" preserveAspectRatio="none">
                  <path id="pes-\${p.index}" d="\${renderSparkline(p.index, 'eng')}"/>
                </svg>
              </div>
            </div>
            <div id="pfi-\${p.index}" style="text-align: center; margin-top: 8px; color: #666; font-size: 0.8rem;">
              Sample #\${p.sampleIndex} | Target: \${formatNumber(p.target)}
            </div>
            <div class="param-limits">
              <div class="param-limit tolerance"><span>LSL</span><span class="param-limit-value">\${formatNumber(p.lsl)}</span></div>
              <div class="param-limit tolerance"><span>USL</span><span class="param-limit-value">\${formatNumber(p.usl)}</span></div>
              <div class="param-limit control"><span>LCL</span><span class="param-limit-value">\${formatNumber(p.lcl)}</span></div>
              <div class="param-limit control"><span>UCL</span><span class="param-limit-value">\${formatNumber(p.ucl)}</span></div>
            </div>
            <div style="margin-top: 8px; display: flex; align-items: center; gap: 6px;">
              <label style="color: #888; font-size: 0.78rem; display: flex; align-items: center; gap: 4px; cursor: pointer; white-space: nowrap;">
                <input type="checkbox" id="pcb-\${p.index}" \${p.sampleValueOverride !== null ? 'checked' : ''}
                  onchange="toggleSampleValueMode(\${p.index}, this.checked)"
                  style="cursor: pointer; width: 13px; height: 13px;">
                Force SampleVal
              </label>
              <input type="text" inputmode="decimal" id="pinp-\${p.index}"
                value="\${p.sampleValueOverride !== null ? p.sampleValueOverride.toFixed(2) : ''}"
                \${p.sampleValueOverride === null ? 'disabled' : ''}
                placeholder="auto"
                style="flex: 1; min-width: 0; padding: 3px 6px; border-radius: 4px; border: 1px solid \${p.sampleValueOverride !== null ? '#4ecca3' : '#333'}; background: #0f0f23; color: \${p.sampleValueOverride !== null ? '#eee' : '#666'}; font-size: 0.78rem;"
                onchange="setSampleValueOverride(\${p.index}, this.value)">
            </div>
            \${qualityControlHtml(p, data.qualityOptions)}
          </div>
          \`;
        }).join('');
      } else {
        // In-place update: only refresh display values and sparklines, never touch inputs
        data.parameters.forEach(p => {
          const card = document.getElementById(\`pcard-\${p.index}\`);
          if (card) card.className = \`param-card \${p.enabled ? '' : 'disabled'}\`;
          if (!data.nodesetMode) {
            const sv = document.getElementById(\`psv-\${p.index}\`);
            if (sv) sv.innerHTML = \`\${formatNumber(p.sampleValue)}<span class="param-unit">\${p.unit}</span>\`;
          }
          const ev = document.getElementById(\`pev-\${p.index}\`);
          if (ev) ev.innerHTML = \`\${formatNumber(p.engValue)}<span class="param-unit">\${p.unit}</span>\`;
          const fi = document.getElementById(\`pfi-\${p.index}\`);
          if (fi) fi.textContent = data.nodesetMode
            ? \`Target: \${formatNumber(p.target)} \${p.unit}\`
            : \`Sample #\${p.sampleIndex} | Target: \${formatNumber(p.target)}\`;
          if (!data.nodesetMode) {
            const ss = document.getElementById(\`pss-\${p.index}\`);
            if (ss) ss.setAttribute('d', renderSparkline(p.index, 'sample'));
          }
          const es = document.getElementById(\`pes-\${p.index}\`);
          if (es) es.setAttribute('d', renderSparkline(p.index, 'eng'));
        });
      }

      // Données reçues du superviseur : pictogrammes des cartes et popup ouverte
      updateWritesBadges(data);
      refreshWritesModal(data.writes);

      // Update chart if open
      if (currentChartParam !== null) {
        const param = data.parameters.find(p => p.index === currentChartParam);
        if (param) updateChartData(param);
      }

      // Update OPC UA clients info
      if (data.opcuaClients) {
        document.getElementById('sessionCount').textContent = data.opcuaClients.sessionCount;
        document.getElementById('channelCount').textContent = data.opcuaClients.channelCount;

        const clientsList = document.getElementById('clientsList');
        if (data.opcuaClients.clients.length === 0) {
          clientsList.innerHTML = '<div style="color: #666; text-align: center;">No clients connected</div>';
        } else {
          clientsList.innerHTML = data.opcuaClients.clients.map(c => \`
            <div style="padding: 4px 0; border-bottom: 1px solid #222;">
              <div style="color: #4ecca3;">\${c.clientDescription}</div>
              <div style="color: #666; font-size: 0.75rem;">Session: \${c.sessionName} | Ch: \${c.channelId ?? '-'}</div>
            </div>
          \`).join('');
        }
      }

      // Update connection blocking toggle
      const blockingToggle = document.getElementById('blockingToggle');
      const blockingLabel = document.getElementById('blockingLabel');
      if (blockingToggle && data.connectionBlocked !== undefined) {
        blockingToggle.checked = data.connectionBlocked;
        if (data.connectionBlocked) {
          blockingLabel.textContent = 'Blocking Active';
          blockingLabel.className = 'toggle-label blocking-active';
        } else {
          blockingLabel.textContent = 'Block Connections';
          blockingLabel.className = 'toggle-label';
        }
      }
    }

    async function disconnectClients() {
      if (!confirm('Disconnect all OPC UA clients?')) return;
      try {
        const res = await fetch('/api/disconnect-clients', { method: 'POST' });
        const data = await res.json();
        if (data.success) {
          console.log('Disconnected ' + data.disconnectedCount + ' client(s)');
        } else {
          alert('Failed to disconnect: ' + data.error);
        }
      } catch (error) {
        alert('Error: ' + error.message);
      }
    }

    async function purgeHistory() {
      if (!confirm("Purger tout l'historique de la base ? Action irréversible.")) return;
      try {
        const res = await fetch('/api/purge-history', { method: 'POST' });
        const data = await res.json();
        if (data.success) {
          alert('Historique purgé : ' + data.deleted.toLocaleString() + ' ligne(s) supprimée(s).');
        } else {
          alert('Échec de la purge : ' + data.error);
        }
      } catch (error) {
        alert('Erreur : ' + error.message);
      }
    }

async function resetPersistence() {
      if (!confirm('Réinitialiser la persistance ? Le serveur redémarrera à zéro au prochain lancement.')) return;
      try {
        const res = await fetch('/api/reset-persistence', { method: 'POST' });
        const data = await res.json();
        if (data.success) {
          alert(data.message);
        } else {
          alert('Erreur: ' + data.error);
        }
      } catch (error) {
        alert('Erreur: ' + error.message);
      }
    }

    async function toggleConnectionBlocking(enabled) {
      try {
        const res = await fetch('/api/connection-blocking', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled })
        });
        const data = await res.json();
        if (data.success) {
          console.log(data.message);
        } else {
          alert('Failed to toggle blocking: ' + data.error);
          // Revert toggle state on error
          document.getElementById('blockingToggle').checked = !enabled;
        }
      } catch (error) {
        alert('Error: ' + error.message);
        // Revert toggle state on error
        document.getElementById('blockingToggle').checked = !enabled;
      }
    }

    function connectWebSocket() {
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(protocol + '//' + window.location.host);

      ws.onopen = () => {
        document.getElementById('wsStatus').className = 'ws-status ws-connected';
        console.log('WebSocket connected');
      };

      ws.onclose = () => {
        document.getElementById('wsStatus').className = 'ws-status ws-disconnected';
        console.log('WebSocket disconnected, reconnecting...');
        setTimeout(connectWebSocket, 2000);
      };

      ws.onmessage = (event) => {
        const msg = JSON.parse(event.data);
        if (msg.type === 'state') {
          updateUI(msg.data);
        }
      };

      ws.onerror = (error) => {
        console.error('WebSocket error:', error);
      };
    }

    async function sendCommand(cmd) {
      try {
        const options = {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' }
        };

        // For reset command, read checkbox state
        if (cmd === 'reset') {
          const checkbox = document.getElementById('resetToNotConfiguredCheck');
          const resetToNotConfigured = checkbox ? checkbox.checked : false;
          options.body = JSON.stringify({ resetToNotConfigured });
        }

        const res = await fetch('/api/command/' + cmd, options);
        const data = await res.json();
        if (!data.success) {
          alert('Command failed: ' + data.error);
        }
      } catch (error) {
        alert('Error: ' + error.message);
      }
    }

    async function changeScenario(name) {
      if (!name) return;
      try {
        const res = await fetch('/api/scenario', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name })
        });
        const data = await res.json();
        if (!data.success) {
          alert('Failed to change scenario: ' + data.error);
        }
      } catch (error) {
        alert('Error: ' + error.message);
      }
    }

    async function setFrequency(type, valueMs) {
      // Update display immediately (SPC slider sends seconds*1000, EngValue sends ms directly)
      if (type === 'spc') {
        document.getElementById('spcFreqValue').textContent = Math.round(valueMs / 1000);
      } else {
        document.getElementById('engFreqValue').textContent = valueMs;
      }

      try {
        const body = type === 'spc'
          ? { spcFrequency: parseInt(valueMs, 10) }
          : { engFrequency: parseInt(valueMs, 10) };

        const res = await fetch('/api/frequency', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        const data = await res.json();
        if (!data.success) {
          alert('Failed to set frequency: ' + data.error);
        }
      } catch (error) {
        alert('Error: ' + error.message);
      }
    }

    // Scenario parameters
    let currentParamDefs = [];

    function updateScenarioParams(paramDefs, params) {
      currentParamDefs = paramDefs || [];
      const container = document.getElementById('scenarioParams');

      if (!paramDefs || paramDefs.length === 0) {
        container.innerHTML = '<div style="color: #666; font-size: 0.85rem; margin-top: 10px;">Aucun paramètre pour ce scénario</div>';
        return;
      }

      container.innerHTML = paramDefs.map(def => {
        const value = params[def.key] ?? def.default;
        return \`
          <div class="scenario-param">
            <label>\${def.label}: <span id="paramValue_\${def.key}">\${value}</span>\${def.unit || ''}</label>
            <input type="range"
              id="param_\${def.key}"
              min="\${def.min}"
              max="\${def.max}"
              step="\${def.step}"
              value="\${value}"
              onchange="setScenarioParam('\${def.key}', this.value)"
              oninput="document.getElementById('paramValue_\${def.key}').textContent = this.value"
            >
          </div>
        \`;
      }).join('');
    }

    async function setScenarioParam(key, value) {
      try {
        const res = await fetch('/api/scenario-params', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ [key]: parseFloat(value) })
        });
        const data = await res.json();
        if (!data.success) {
          alert('Failed to set param: ' + data.error);
        }
      } catch (error) {
        alert('Error: ' + error.message);
      }
    }

    async function resetScenarioTime() {
      try {
        await fetch('/api/scenario-reset-time', { method: 'POST' });
      } catch (error) {
        alert('Error: ' + error.message);
      }
    }

    async function setStorageFill(value) {
      try {
        const res = await fetch('/api/storage-fill', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ value: parseInt(value, 10) })
        });
        const data = await res.json();
        if (!data.success) {
          alert('Failed to set storage fill: ' + data.error);
        }
      } catch (error) {
        alert('Error: ' + error.message);
      }
    }

    function toggleSampleValueMode(paramIndex, manual) {
      const inp = document.getElementById(\`pinp-\${paramIndex}\`);
      if (manual) {
        // Read current displayed sample value to use as initial forced value
        const svEl = document.getElementById(\`psv-\${paramIndex}\`);
        const currentVal = svEl ? parseFloat(svEl.textContent) : 0;
        const initVal = isNaN(currentVal) ? 0 : Math.round(currentVal * 100) / 100;
        if (inp) {
          inp.disabled = false;
          inp.value = initVal.toFixed(2);
          inp.style.borderColor = '#4ecca3';
          inp.style.color = '#eee';
          inp.focus();
          inp.select();
        }
        setSampleValueOverride(paramIndex, initVal);
      } else {
        if (inp) {
          inp.disabled = true;
          inp.value = '';
          inp.style.borderColor = '#333';
          inp.style.color = '#666';
        }
        setSampleValueOverride(paramIndex, null);
      }
    }

    async function setSampleValueOverride(paramIndex, value) {
      let parsed = value === null ? null : parseFloat(value);
      if (parsed !== null && isNaN(parsed)) return;
      // Round to 2 decimal places
      if (parsed !== null) parsed = Math.round(parsed * 100) / 100;
      try {
        const res = await fetch('/api/sample-value-override', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ parameterIndex: paramIndex, value: parsed })
        });
        const data = await res.json();
        if (!data.success) {
          alert('Failed to set SampleValue override: ' + data.error);
        }
      } catch (error) {
        alert('Error: ' + error.message);
      }
    }

    function toggleQualityOverride(paramIndex, force) {
      const sel = document.getElementById(\`pqs-\${paramIndex}\`);
      if (force) {
        if (sel) {
          if (!sel.value) sel.value = 'Bad';
          sel.disabled = false;
          sel.style.borderColor = '#e74c3c';
          sel.style.color = '#eee';
        }
        setQualityOverride(paramIndex, sel ? sel.value : 'Bad');
      } else {
        if (sel) {
          sel.disabled = true;
          sel.style.borderColor = '#333';
          sel.style.color = '#666';
        }
        setQualityOverride(paramIndex, null);
      }
    }

    async function setQualityOverride(paramIndex, quality) {
      try {
        const res = await fetch('/api/quality-override', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ parameterIndex: paramIndex, quality: quality })
        });
        const data = await res.json();
        if (!data.success) {
          alert('Failed to set quality override: ' + data.error);
        }
      } catch (error) {
        alert('Error: ' + error.message);
      }
    }

    async function toggleHeartbeatSimulation(enabled) {
      try {
        const res = await fetch('/api/heartbeat-simulation', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled })
        });
        const data = await res.json();
        if (!data.success) {
          alert('Failed to toggle heartbeat simulation: ' + data.error);
        }
      } catch (error) {
        alert('Error: ' + error.message);
      }
    }

    async function toggleForceSpcEmission() {
      if (!state) return;

      const newState = !state.forceSpcEmission;

      try {
        const res = await fetch('/api/force-spc-emission', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ forceSpcEmission: newState })
        });
        const data = await res.json();
        if (!data.success) {
          alert('Failed to toggle force SPC emission: ' + data.error);
        }
      } catch (error) {
        alert('Error: ' + error.message);
      }
    }

    // Event injection
    function getEventDuration() {
      return parseInt(document.getElementById('eventDuration').value, 10) || 5;
    }

    async function injectEvent(eventType, duration = 1, params = {}) {
      try {
        const res = await fetch('/api/inject-event', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ eventType, duration, params })
        });
        const data = await res.json();
        if (!data.success) {
          alert('Failed to inject event: ' + data.error);
        }
      } catch (error) {
        alert('Error: ' + error.message);
      }
    }

    async function clearEvents() {
      try {
        await fetch('/api/clear-events', { method: 'POST' });
      } catch (error) {
        alert('Error: ' + error.message);
      }
    }

    // ================= Données reçues du superviseur (écritures OPC UA) =================
    let writesParam = null;        // index du paramètre affiché dans la popup (null : fermée)
    let writesVersion = -1;        // version du journal affichée
    let writesLoading = false;
    let lastDashboardData = null;

    const WRITES_HEALTH_TITLE = {
      none: 'Aucune donnée reçue du superviseur',
      ok: 'Données reçues du superviseur : complètes',
      warn: 'Données reçues du superviseur : un nœud manque ou n’a pas été renvoyé au dernier Configure',
      error: 'Données reçues du superviseur : au moins une écriture refusée par le simulateur'
    };
    // Liste lue dans un NodeSet (--expected-nodes) : un nœud non reçu n'est pas une anomalie
    const WRITES_HEALTH_TITLE_NODESET = {
      none: WRITES_HEALTH_TITLE.none,
      ok: 'Données reçues du superviseur : aucune anomalie',
      warn: 'Données reçues du superviseur : un nœud n’a pas été renvoyé au dernier Configure',
      error: WRITES_HEALTH_TITLE.error
    };
    function healthTitle(writes, health) {
      return ((writes && writes.listSource) ? WRITES_HEALTH_TITLE_NODESET : WRITES_HEALTH_TITLE)[health];
    }
    // Libellés de CCAcquisitionStatusEnum, comme dans WinCC OA
    const ACQ_STATE_LABEL = {
      0: 'Non configurée', 1: 'Prête', 2: 'Acquisition en cours', 3: 'Acquisition arrêtée',
      8: 'Configuration en cours', 9: 'Erreur de configuration'
    };
    function acqStateLabel(s) {
      if (s === null || s === undefined) return '—';
      return (ACQ_STATE_LABEL[s] || 'État') + ' (' + s + ')';
    }
    const NODE_STATE_LABEL = {
      ok: 'Reçu',
      refused: 'Refusé',
      stale: 'Non renvoyé au dernier Configure',
      missing: 'Jamais reçu'
    };

    function esc(v) {
      return String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function fmtWriteValue(v) {
      if (v === null || v === undefined) return '—';
      if (typeof v === 'string') return JSON.stringify(v);
      if (typeof v === 'object') return JSON.stringify(v);
      return String(v);
    }

    function fmtWriteTime(iso) {
      if (!iso) return '—';
      const d = new Date(iso);
      return d.toLocaleTimeString('fr-FR') + '.' + String(d.getMilliseconds()).padStart(3, '0');
    }

    function fmtWriteDateTime(iso) {
      if (!iso) return '—';
      const d = new Date(iso);
      return d.toLocaleDateString('fr-FR') + ' ' + fmtWriteTime(iso);
    }

    function writesSummaryOf(writes, index) {
      const empty = { count: 0, refused: 0, lastAt: null, health: 'none' };
      if (!writes) return empty;
      if (index === 0) return writes.machine || empty;
      return (writes.params && writes.params[index]) || empty;
    }

    function writesBadgeHtml(p, writes) {
      if (!writes) return '';
      const s = writesSummaryOf(writes, p.index);
      return '<button class="dlw-btn dlw-' + s.health + '" id="pdw-' + p.index + '"'
        + ' onclick="openWritesModal(' + p.index + ')" title="' + esc(healthTitle(writes, s.health)) + '">DL'
        + (s.refused ? ' ' + s.refused : '') + '</button>';
    }

    function updateWritesBadges(data) {
      lastDashboardData = data;
      if (!data.writes) return;
      data.parameters.forEach(p => {
        const b = document.getElementById('pdw-' + p.index);
        if (!b) return;
        const s = writesSummaryOf(data.writes, p.index);
        const cls = 'dlw-btn dlw-' + s.health;
        if (b.className !== cls) b.className = cls;
        b.title = healthTitle(data.writes, s.health);
        b.textContent = 'DL' + (s.refused ? ' ' + s.refused : '');
      });
      const m = document.getElementById('pdw-0');
      if (m) {
        const s = writesSummaryOf(data.writes, 0);
        const cls = 'dlw-btn dlw-' + s.health;
        if (m.className !== cls) m.className = cls;
        m.title = healthTitle(data.writes, s.health) + ' (machine : Station.* et Station.Context.*)';
        m.textContent = 'DL' + (s.refused ? ' ' + s.refused : '');
      }
    }

    function openWritesModal(index) {
      writesParam = index;
      writesVersion = -1;
      const p = lastDashboardData && lastDashboardData.parameters.find(x => x.index === index);
      document.getElementById('writesTitle').textContent = index === 0
        ? 'Machine · Données reçues du superviseur'
        : 'P' + String(index).padStart(2, '0') + (p ? ' — ' + p.name : '') + ' · Données reçues du superviseur';
      document.getElementById('writesBody').innerHTML = '<div class="writes-empty">Chargement…</div>';
      document.getElementById('writesModal').classList.add('show');
      loadWritesDetail();
    }

    function toggleWritesHelp() {
      const help = document.getElementById('writesHelp');
      help.hidden = !help.hidden;
      document.querySelector('.writes-help-btn').classList.toggle('active', !help.hidden);
    }

    function closeWritesModal() {
      writesParam = null;
      document.getElementById('writesModal').classList.remove('show');
    }

    let writesRenderedAt = 0;
    function refreshWritesModal(writes) {
      if (writesParam === null || !writes) return;
      // Machine : rafraîchie aussi sans nouvelle écriture, pour que l'âge du signe de vie avance
      const stale = writesParam === 0 && Date.now() - writesRenderedAt > 2000;
      if (writes.version === writesVersion && !stale) return;
      loadWritesDetail();
    }

    async function loadWritesDetail() {
      if (writesParam === null || writesLoading) return;
      writesLoading = true;
      const index = writesParam;
      try {
        const res = await fetch('/api/datalogger-writes/' + (index === 0 ? 'machine' : index));
        const detail = await res.json();
        if (!res.ok) throw new Error(detail.error || res.statusText);
        if (writesParam !== index) return;
        writesVersion = detail.version;
        renderWritesDetail(detail);
      } catch (error) {
        document.getElementById('writesBody').innerHTML =
          '<div class="writes-empty" style="color: #e74c3c;">Lecture du journal impossible : ' + esc(error.message) + '</div>';
      } finally {
        writesLoading = false;
      }
    }

    function statusBadge(rec) {
      return rec.ok
        ? '<span class="wst wst-ok">' + esc(rec.status) + '</span>'
        : '<span class="wst wst-refused">' + esc(rec.status) + '</span>';
    }

    /** Groupe d'un nœud machine, par préfixe : Context (Station.Context.*) ou Station (le reste). */
    function machineGroupOf(path) {
      if (/(^|[.])Context[.]/.test(path)) return 'Context — contexte de production (Station.Context.*)';
      return 'Station — configuration, commandes, temps (Station.*)';
    }

    function renderWritesDetail(d) {
      const w = lastDashboardData && lastDashboardData.writes;
      const isMachine = writesParam === 0;
      const p = !isMachine && lastDashboardData && lastDashboardData.parameters.find(x => x.index === writesParam);
      let html = '<div class="writes-info">';
      html += 'Dernier Configure reçu : <b>' + fmtWriteDateTime(d.configureAt) + '</b>';
      html += ' · précédent : ' + fmtWriteDateTime(d.prevConfigureAt);
      if (w && w.heartbeat) {
        html += '<br>Signe de vie : ' + w.heartbeat.count + ' écriture(s), dernière à ' + fmtWriteTime(w.heartbeat.lastAt)
          + ' (valeur ' + esc(fmtWriteValue(w.heartbeat.lastValue)) + ')';
        if (isMachine && w.heartbeat.lastAt) {
          const age = Math.round((Date.now() - new Date(w.heartbeat.lastAt).getTime()) / 1000);
          html += age > 15
            ? ' <span class="wst wst-refused">rien depuis ' + age + ' s</span>'
            : ' <span class="wst wst-ok">actif</span>';
        }
      }
      if (isMachine && lastDashboardData) {
        html += '<br>État d’acquisition actuel : <b>' + esc(acqStateLabel(lastDashboardData.stationState.status)) + '</b>';
        html += '<br>Modèle : ' + (lastDashboardData.extendedConfig
          ? '<b>étendu</b> (--extended-config : Threshold, Hysteresis, TimeDelay et ExternalTimeReference présents, absents du firmware V19)'
          : 'fidèle au firmware V19 (conditions limitées à Type et ParameterIndex ; --extended-config pour ajouter les autres nœuds)');
      }
      html += '<br>Liste des nœuds : ' + (d.listSource
        ? 'variables inscriptibles de <b>' + esc(d.listSource.file) + '</b> ('
          + (d.listSource.rule === 'accessLevel' ? 'AccessLevel' : 'AccessLevel inexploitable : Config.*, Context.* hors *Info*, ExternalTimeReference') + ')'
        : 'intégrée au simulateur (--expected-nodes &lt;NodeSet.xml&gt; pour la lire dans un fichier)');
      html += '<br>' + d.summary.count + ' écriture(s) reçue(s) pour ' + (isMachine ? 'la machine' : 'ce paramètre')
        + ' (hors signe de vie), dont ' + d.summary.refused + ' refusée(s).';
      html += '</div>';

      if (p) {
        html += '<div class="writes-info" style="margin-top: 6px;">Tolérances propres au simulateur (affichées sur la carte, non modifiées par les écritures) : LSL '
          + formatNumber(p.lsl) + ' · USL ' + formatNumber(p.usl) + ' ' + esc(p.unit) + '</div>';
      }

      // Machine : commandes reçues et leur effet sur la machine d'état
      const isCommand = (path) => /(^|[.])Command[.][A-Za-z]+$/.test(path);
      if (isMachine) {
        const cmds = d.history.filter(h => isCommand(h.path));
        html += '<div class="writes-section">Commandes reçues (' + cmds.length + ')</div>';
        if (cmds.length === 0) {
          html += '<div class="writes-empty">Aucune commande reçue.</div>';
        } else {
          html += '<div class="writes-history" style="max-height: 220px;"><table class="writes-table"><tr><th>Heure</th><th>Commande</th><th>Valeur</th><th>Statut</th><th>État avant</th><th>État juste après</th><th>Effet</th></tr>';
          cmds.forEach(h => {
            const name = h.path.split('.').pop();
            let effect = '';
            if (h.ok && h.value === true && h.stateBefore !== undefined && h.stateBefore !== null) {
              effect = h.stateBefore === h.stateAfter
                ? '<span class="wst wst-stale">Sans effet (transition refusée)</span>'
                : '<span class="wst wst-ok">Transition</span>';
            }
            html += '<tr' + (h.ok ? '' : ' class="refused"') + '>'
              + '<td class="nowrap">' + fmtWriteTime(h.at) + '</td>'
              + '<td class="mono">' + esc(name) + '</td>'
              + '<td class="mono">' + esc(fmtWriteValue(h.value)) + '</td>'
              + '<td>' + statusBadge(h) + '</td>'
              + '<td>' + esc(acqStateLabel(h.stateBefore)) + '</td>'
              + '<td>' + esc(acqStateLabel(h.stateAfter)) + '</td>'
              + '<td>' + effect + '</td>'
              + '</tr>';
          });
          html += '</table></div>';
        }
      }

      // Nœuds : ceux qu'un superviseur écrit avant « Configurer », reçus ou non, puis les autres
      // nœuds reçus (hors commandes pour la machine, listées à part)
      const knownPaths = new Set(d.nodes.map(n => n.path));
      const others = d.latest.filter(l => !knownPaths.has(l.path) && !(isMachine && isCommand(l.path)));
      const rows = d.nodes.map(n => ({ path: n.path, label: n.label, optional: n.optional, state: n.state, l: n.latest }))
        .concat(others.map(l => ({ path: l.path, label: '', optional: true, state: l.ok ? 'ok' : 'refused', l: l })));
      if (isMachine) rows.sort((a, b) => machineGroupOf(b.path).localeCompare(machineGroupOf(a.path))); // Station avant Context, ordre conservé
      const received = rows.filter(r => r.l).length;
      html += '<div class="writes-section">Nœuds (' + received + ' reçu(s) sur ' + rows.length + ')</div>';
      html += '<table class="writes-table"><tr><th>Donnée</th><th>Nœud</th><th>Valeur reçue</th><th>Valeur du nœud</th><th>Écritures</th><th>Dernière</th><th>État</th></tr>';
      let group = '';
      rows.forEach(r => {
        const l = r.l;
        if (isMachine && machineGroupOf(r.path) !== group) {
          group = machineGroupOf(r.path);
          html += '<tr><td colspan="7" class="writes-group">' + esc(group) + '</td></tr>';
        }
        let stateCls = 'wst-' + r.state;
        let stateTxt = NODE_STATE_LABEL[r.state];
        if (r.state === 'refused' && l) stateTxt += ' (' + l.status + ')';
        if (r.optional && r.state === 'missing') {
          stateCls = 'wst-optional';
          stateTxt = d.listSource ? 'Non reçu' : 'Non envoyé (facultatif)';
        }
        html += '<tr' + (r.state === 'refused' ? ' class="refused"' : '') + '>'
          + '<td>' + esc(r.label) + '</td>'
          + '<td class="mono">' + esc(r.path) + '</td>'
          + '<td class="mono">' + (l ? esc(fmtWriteValue(l.value)) + ' <span style="color:#666">' + esc(l.dataType) + '</span>' : '—') + '</td>'
          + '<td class="mono">' + (l ? esc(fmtWriteValue(l.currentValue)) : '—') + '</td>'
          + '<td>' + (l ? l.count : '—') + '</td>'
          + '<td class="nowrap">' + (l ? fmtWriteTime(l.at) : '—') + '</td>'
          + '<td><span class="wst ' + stateCls + '">' + esc(stateTxt) + '</span></td>'
          + '</tr>';
      });
      html += '</table>';

      // 3. Historique, le plus récent en tête
      html += '<div class="writes-section">Historique (' + d.history.length + ' dernière(s) écriture(s))</div>';
      if (d.history.length === 0) {
        html += '<div class="writes-empty">Aucune écriture reçue pour ' + (isMachine ? 'la machine' : 'ce paramètre') + '.</div>';
      } else {
        html += '<div class="writes-history"><table class="writes-table"><tr><th>Heure</th><th>Nœud</th><th>Valeur</th><th>Type</th><th>Statut</th><th>Client</th></tr>';
        d.history.forEach(h => {
          html += '<tr' + (h.ok ? '' : ' class="refused"') + '>'
            + '<td class="nowrap">' + fmtWriteTime(h.at) + '</td>'
            + '<td class="mono">' + esc(h.path) + (h.attribute !== 'Value' ? ' [' + esc(h.attribute) + ']' : '') + '</td>'
            + '<td class="mono">' + esc(fmtWriteValue(h.value)) + '</td>'
            + '<td class="nowrap">' + esc(h.dataType) + '</td>'
            + '<td>' + statusBadge(h) + '</td>'
            + '<td style="color:#888">' + esc(h.client) + '</td>'
            + '</tr>';
        });
        html += '</table></div>';
      }

      // Garder la position de défilement des listes et de la popup entre deux rafraîchissements
      const body = document.getElementById('writesBody');
      const scrolls = Array.from(body.querySelectorAll('.writes-history')).map(el => el.scrollTop);
      const content = body.closest('.modal-content');
      const contentScroll = content ? content.scrollTop : 0;
      body.innerHTML = html;
      body.querySelectorAll('.writes-history').forEach((el, i) => { if (scrolls[i]) el.scrollTop = scrolls[i]; });
      if (content) content.scrollTop = contentScroll;
      writesRenderedAt = Date.now();
    }

    async function clearWritesJournal() {
      if (!confirm('Vider le journal des données reçues (tous les paramètres et la machine) ?')) return;
      try {
        await fetch('/api/datalogger-writes/clear', { method: 'POST' });
        writesVersion = -1;
        loadWritesDetail();
      } catch (error) {
        alert('Erreur : ' + error.message);
      }
    }

    document.getElementById('writesModal').addEventListener('click', (e) => {
      if (e.target.id === 'writesModal') closeWritesModal();
    });

    // Close modal on background click
    document.getElementById('chartModal').addEventListener('click', (e) => {
      if (e.target.id === 'chartModal') closeChartModal();
    });

    // Close modal on Escape key
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { closeChartModal(); closeWritesModal(); }
    });

    // Draggable modal
    let isDragging = false;
    let dragOffsetX = 0;
    let dragOffsetY = 0;
    const modalContent = document.querySelector('.modal-content');
    const modalHeader = document.querySelector('.modal-header');

    modalHeader.addEventListener('mousedown', (e) => {
      if (e.target.classList.contains('modal-close')) return;
      isDragging = true;
      const rect = modalContent.getBoundingClientRect();
      dragOffsetX = e.clientX - rect.left;
      dragOffsetY = e.clientY - rect.top;
      modalContent.style.transition = 'none';
    });

    document.addEventListener('mousemove', (e) => {
      if (!isDragging) return;
      const x = e.clientX - dragOffsetX;
      const y = e.clientY - dragOffsetY;
      modalContent.style.left = x + 'px';
      modalContent.style.top = y + 'px';
      modalContent.style.right = 'auto';
      modalContent.style.transform = 'none';
    });

    document.addEventListener('mouseup', () => {
      isDragging = false;
      if (modalContent) modalContent.style.transition = '';
    });

    // Reset modal position when opening
    function resetModalPosition() {
      modalContent.style.left = '';
      modalContent.style.top = '20px';
      modalContent.style.right = '';
      modalContent.style.transform = '';
    }

    // Initial load
    fetch('/api/state')
      .then(res => res.json())
      .then(updateUI)
      .catch(console.error);

    // Connect WebSocket
    connectWebSocket();
  </script>
</body>
</html>`;
  }
}
