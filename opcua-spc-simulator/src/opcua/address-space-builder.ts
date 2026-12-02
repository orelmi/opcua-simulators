/**
 * OPC UA Address Space Builder
 * Creates the CC (Control Chart) namespace based on the NodeSet XML
 */

import {
  AddressSpace,
  DataType,
  Namespace,
  UAObject,
  UAVariable,
  Variant,
  VariantArrayType,
  StatusCodes,
  DataValue,
  HistoryReadResult,
  NumericRange,
  AccessLevelFlag,
  HistoryData,
  coerceStatusCode,
} from 'node-opcua';
import { ParameterConfig, AcquisitionStatus, TriggerType, CLIOptions } from '../types';
import { SQLiteHistoryStore } from '../database/sqlite-store';
import { ParameterSimulator, ParameterState } from '../simulation/parameter-simulator';
import { StationStateMachine } from '../simulation/station-state-machine';
import { resolveStatusCode } from './quality-codes';

const NAMESPACE_URI = 'http://opcua-simulators.local/UA/msp';

export interface CCParameter {
  object: UAObject;
  sampleValue: UAVariable;
  sampleIndex: UAVariable;
  engValue: UAVariable;
  name: UAVariable;
  parameterIndex: UAVariable;
  enabled: UAVariable;
  physicalUnit: UAVariable;
  // Config/Processing
  processingObject: UAObject;
  processingFunction: UAVariable;
  processingWindowSize: UAVariable;
  // Config/ProcessingFilter
  processingFilterObject: UAObject;
  filterType: UAVariable;
  filterOrder: UAVariable;
  filterLowCut: UAVariable;
  filterHighCut: UAVariable;
  filterBandType: UAVariable;
  // Config/SampleRate
  sampleRate: UAVariable;
}

export interface StationNodes {
  object: UAObject;
  name: UAVariable;
  serialNumber: UAVariable;
  manufacturer: UAVariable;
  heartbeat: UAVariable;
  heartbeatAck: UAVariable;
  stateObject: UAObject;
  statusValue: UAVariable;
  startedAt: UAVariable;
  stoppedAt: UAVariable;
  commandObject: UAObject;
  configureCmd: UAVariable;
  startCmd: UAVariable;
  stopCmd: UAVariable;
  resetCmd: UAVariable;
  metricsObject: UAObject;
  cycleTime: UAVariable;
  info1: UAVariable;
  info2: UAVariable;
  startupTime: UAVariable;
  storageFillPercentage: UAVariable;
  upTimeSeconds: UAVariable;
  contextObject: UAObject;
  doubleInfo1: UAVariable;
  doubleInfo2: UAVariable;
  doubleInfo3: UAVariable;
  operationId: UAVariable;
  productionOrderId: UAVariable;
  routingId: UAVariable;
  specDouble1: UAVariable;
  specDouble2: UAVariable;
  specDouble3: UAVariable;
  specString1: UAVariable;
  specString2: UAVariable;
  specString3: UAVariable;
}

export class AddressSpaceBuilder {
  private addressSpace: AddressSpace;
  private namespace: Namespace;
  private parameters: Map<number, CCParameter> = new Map();
  private historyStore: SQLiteHistoryStore;
  private simulator: ParameterSimulator;
  private stateMachine: StationStateMachine;
  private stationNodes: StationNodes | null = null;
  private options: CLIOptions;
  private numericIdCounter: number = 6000; // Start at 6000 for custom nodes
  private heartbeatSimulationEnabled: boolean = true;
  private storageFillOverride: number | null = null;
  private metricsIntervalId: ReturnType<typeof setInterval> | null = null;
  /** Plage des NodeId numériques du modèle étendu */
  private extendedIdCounter: number = 9000;
  private startThreshold: UAVariable | null = null;
  private stopThreshold: UAVariable | null = null;
  private stringInfo1: UAVariable | null = null;

  constructor(
    addressSpace: AddressSpace,
    historyStore: SQLiteHistoryStore,
    simulator: ParameterSimulator,
    stateMachine: StationStateMachine,
    options: CLIOptions
  ) {
    this.addressSpace = addressSpace;

    // Get or create namespace based on requested index
    // ns=0 is OPC UA Foundation, ns=1 is server namespace
    if (options.namespaceIndex === 1) {
      // Use the server's own namespace (index 1)
      this.namespace = addressSpace.getOwnNamespace();
    } else {
      // Register a new namespace (will get index 2 or higher)
      this.namespace = addressSpace.registerNamespace(NAMESPACE_URI);
    }

    this.historyStore = historyStore;
    this.simulator = simulator;
    this.stateMachine = stateMachine;
    this.options = options;
  }

  getHeartbeatSimulationEnabled(): boolean {
    return this.heartbeatSimulationEnabled;
  }

  setHeartbeatSimulationEnabled(enabled: boolean): void {
    this.heartbeatSimulationEnabled = enabled;
    console.log(`[OPC UA] Heartbeat simulation ${enabled ? 'enabled' : 'disabled'}`);
  }

  getStorageFillOverride(): number | null {
    return this.storageFillOverride;
  }

  setStorageFillOverride(value: number | null): void {
    this.storageFillOverride = value;
    if (value !== null && this.stationNodes) {
      this.stationNodes.storageFillPercentage.setValueFromSource(
        new Variant({ dataType: DataType.Double, value }),
        StatusCodes.Good,
        new Date()
      );
    }
    console.log(`[OPC UA] StorageFillPercentage ${value !== null ? `set to ${value}%` : 'back to auto'}`);
  }

  /**
   * Generate a NodeId based on the configured format
   * @param path The path of the node (e.g., "Station.Name" or "P01.SampleValue")
   * @returns NodeId string in format s=Path or i=NNN (namespace is handled by the namespace object)
   */
  private generateNodeId(path: string): string {
    if (this.options.nodeIdFormat === 'string') {
      // Use string NodeId format: s=Path.To.Node
      return `s=${path}`;
    } else {
      // Use numeric NodeId format: i=NNNNN
      return `i=${this.numericIdCounter++}`;
    }
  }

  /**
   * NodeId d'un nœud du modèle étendu. En format numérique, il prend sa propre plage (9000+) :
   * activer l'option ne décale pas les NodeId des autres nœuds, déjà adressés côté client.
   */
  private generateExtendedNodeId(path: string): string {
    return this.options.nodeIdFormat === 'string' ? `s=${path}` : `i=${this.extendedIdCounter++}`;
  }

  /** Variable Double inscriptible d'une condition de déclenchement (modèle étendu). */
  private addConditionDouble(parent: UAObject, prefix: string, name: string): UAVariable {
    return this.namespace.addVariable({
      nodeId: this.generateExtendedNodeId(`${prefix}.${name}`),
      componentOf: parent,
      browseName: name,
      displayName: name,
      dataType: DataType.Double,
      value: { dataType: DataType.Double, value: 0 },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });
  }

  /**
   * Contrôle de la configuration au « Configure ». Modèle étendu : règle du modèle de données
   * (StartCondition.Threshold ≥ StopCondition.Threshold), sinon ConfigurationError (9).
   * Renvoie le message d'erreur, '' si la configuration est acceptée.
   */
  private checkConfiguration(): string {
    if (!this.startThreshold || !this.stopThreshold) return '';
    const start = Number(this.startThreshold.readValue().value.value) || 0;
    const stop = Number(this.stopThreshold.readValue().value.value) || 0;
    if (start < stop) {
      return `Station.Config.StartCondition.Threshold = ${start} < StopCondition.Threshold = ${stop} !`;
    }
    return '';
  }

  /** Message d'erreur de configuration dans Context.StringInfo1 (vidé si la configuration passe). */
  private writeConfigError(message: string): void {
    this.stringInfo1?.setValueFromSource(
      new Variant({ dataType: DataType.String, value: message }),
      StatusCodes.Good,
      new Date()
    );
  }

  /**
   * Build the complete CC address space
   */
  build(parameterConfigs: ParameterConfig[]): void {
    // Create CCParameterType
    this.createCCParameterType();

    // Create CCRangeType
    this.createCCRangeType();

    // Create Station object with state machine
    this.createStationObject();

    // Create parameters P01-P24
    for (const config of parameterConfigs) {
      this.createParameter(config);
    }

    // Bind state machine to OPC UA nodes
    this.bindStateMachine();

    // Re-apply quality to current values immediately when a forced quality toggles
    this.simulator.on('qualityOverrideChanged', ({ index }: { index: number }) => {
      this.reapplyQuality(index);
    });

    console.log(`Address space built with ${parameterConfigs.length} parameters`);
  }

  /**
   * Create the CCParameterType object type
   */
  private createCCParameterType(): void {
    const baseObjectType = this.addressSpace.findObjectType('BaseObjectType')!;

    this.namespace.addObjectType({
      browseName: 'CCParameterType',
      subtypeOf: baseObjectType,
    });
  }

  /**
   * Create the CCRangeType object type
   */
  private createCCRangeType(): void {
    const baseObjectType = this.addressSpace.findObjectType('BaseObjectType')!;

    this.namespace.addObjectType({
      browseName: 'CCRangeType',
      subtypeOf: baseObjectType,
    });
  }

  /**
   * Create a CC Parameter object (P01-P24)
   */
  private createParameter(config: ParameterConfig): void {
    const objectsFolder = this.addressSpace.rootFolder.objects;
    const pName = config.name; // e.g., "P01"

    // Create parameter object
    const paramObject = this.namespace.addObject({
      nodeId: this.generateNodeId(pName),
      organizedBy: objectsFolder,
      browseName: config.name,
      displayName: config.name,
    });

    // Create SampleValue variable with historization
    const sampleValue = this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.SampleValue`),
      componentOf: paramObject,
      browseName: 'SampleValue',
      displayName: 'SampleValue',
      dataType: DataType.Double,
      value: { dataType: DataType.Double, value: config.toleranceLimits.target },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.HistoryRead,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.HistoryRead,
      historizing: true,
    });

    // Set up history read capability
    this.setupHistoryRead(sampleValue, config.index);

    // Create SampleIndex variable (using UInt32 for simplicity)
    const sampleIndex = this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.SampleIndex`),
      componentOf: paramObject,
      browseName: 'SampleIndex',
      displayName: 'SampleIndex',
      dataType: DataType.UInt32,
      value: { dataType: DataType.UInt32, value: 0 },
    });

    // Create EngValue variable (no historization - real-time only)
    const engValue = this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.EngValue`),
      componentOf: paramObject,
      browseName: 'EngValue',
      displayName: 'EngValue',
      dataType: DataType.Double,
      value: { dataType: DataType.Double, value: config.toleranceLimits.target },
      accessLevel: AccessLevelFlag.CurrentRead,
      userAccessLevel: AccessLevelFlag.CurrentRead,
      historizing: false,
    });

    // Create Name variable (display name like "WeldCurrent")
    const nameVar = this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.Name`),
      componentOf: paramObject,
      browseName: 'Name',
      displayName: 'Name',
      dataType: DataType.String,
      value: { dataType: DataType.String, value: config.displayName },
    });

    // Create ParameterIndex variable
    const parameterIndexVar = this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.ParameterIndex`),
      componentOf: paramObject,
      browseName: 'ParameterIndex',
      displayName: 'ParameterIndex',
      dataType: DataType.UInt32,
      value: { dataType: DataType.UInt32, value: config.index },
    });

    // Create Enabled variable
    const enabledVar = this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.Enabled`),
      componentOf: paramObject,
      browseName: 'Enabled',
      displayName: 'Enabled',
      dataType: DataType.Boolean,
      value: { dataType: DataType.Boolean, value: config.enabled },
    });

    // Create PhysicalUnit variable
    const physicalUnitVar = this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.PhysicalUnit`),
      componentOf: paramObject,
      browseName: 'PhysicalUnit',
      displayName: 'PhysicalUnit',
      dataType: DataType.String,
      value: { dataType: DataType.String, value: config.unit },
    });

    // Create Config sub-object with limits
    const configObject = this.namespace.addObject({
      nodeId: this.generateNodeId(`${pName}.Config`),
      componentOf: paramObject,
      browseName: 'Config',
      displayName: 'Config',
    });

    // Create EngRange (tolerance limits)
    const engRange = this.namespace.addObject({
      nodeId: this.generateNodeId(`${pName}.Config.EngRange`),
      componentOf: configObject,
      browseName: 'EngRange',
      displayName: 'EngRange',
    });

    this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.Config.EngRange.MinimumValue`),
      componentOf: engRange,
      browseName: 'MinimumValue',
      displayName: 'MinimumValue',
      dataType: DataType.Double,
      value: { dataType: DataType.Double, value: config.toleranceLimits.lsl },
    });

    this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.Config.EngRange.MaximumValue`),
      componentOf: engRange,
      browseName: 'MaximumValue',
      displayName: 'MaximumValue',
      dataType: DataType.Double,
      value: { dataType: DataType.Double, value: config.toleranceLimits.usl },
    });

    // Create Config/Processing object (CCProcessingConfigType)
    const processingObject = this.namespace.addObject({
      nodeId: this.generateNodeId(`${pName}.Config.Processing`),
      componentOf: configObject,
      browseName: 'Processing',
      displayName: 'Processing',
    });

    // Config/Processing/Function (UInt16 - ProcessingFunctionEnum: None=0, Average=1, MovingAverage=2)
    const processingFunction = this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.Config.Processing.Function`),
      componentOf: processingObject,
      browseName: 'Function',
      displayName: 'Function',
      dataType: DataType.UInt16,
      value: { dataType: DataType.UInt16, value: 0 }, // None by default
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Config/Processing/WindowSize (UInt32)
    const processingWindowSize = this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.Config.Processing.WindowSize`),
      componentOf: processingObject,
      browseName: 'WindowSize',
      displayName: 'WindowSize',
      dataType: DataType.UInt32,
      value: { dataType: DataType.UInt32, value: 1 },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Create Config/ProcessingFilter object (CCProcessingFilterType)
    const processingFilterObject = this.namespace.addObject({
      nodeId: this.generateNodeId(`${pName}.Config.ProcessingFilter`),
      componentOf: configObject,
      browseName: 'ProcessingFilter',
      displayName: 'ProcessingFilter',
    });

    // Config/ProcessingFilter/FilterType (Int16)
    const filterType = this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.Config.ProcessingFilter.FilterType`),
      componentOf: processingFilterObject,
      browseName: 'FilterType',
      displayName: 'FilterType',
      dataType: DataType.Int16,
      value: { dataType: DataType.Int16, value: 0 },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Config/ProcessingFilter/Order (Int16)
    const filterOrder = this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.Config.ProcessingFilter.Order`),
      componentOf: processingFilterObject,
      browseName: 'Order',
      displayName: 'Order',
      dataType: DataType.Int16,
      value: { dataType: DataType.Int16, value: 0 },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Config/ProcessingFilter/LowCut (Double)
    const filterLowCut = this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.Config.ProcessingFilter.LowCut`),
      componentOf: processingFilterObject,
      browseName: 'LowCut',
      displayName: 'LowCut',
      dataType: DataType.Double,
      value: { dataType: DataType.Double, value: 0.0 },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Config/ProcessingFilter/HighCut (Double)
    const filterHighCut = this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.Config.ProcessingFilter.HighCut`),
      componentOf: processingFilterObject,
      browseName: 'HighCut',
      displayName: 'HighCut',
      dataType: DataType.Double,
      value: { dataType: DataType.Double, value: 0.0 },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Config/ProcessingFilter/BandType (Int16)
    const filterBandType = this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.Config.ProcessingFilter.BandType`),
      componentOf: processingFilterObject,
      browseName: 'BandType',
      displayName: 'BandType',
      dataType: DataType.Int16,
      value: { dataType: DataType.Int16, value: 0 },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Config/SampleRate (UInt32) - sample rate in milliseconds
    const sampleRateVar = this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.Config.SampleRate`),
      componentOf: configObject,
      browseName: 'SampleRate',
      displayName: 'SampleRate',
      dataType: DataType.UInt32,
      value: { dataType: DataType.UInt32, value: config.sampleRate },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Config/RawRange (same as EngRange, required by WinCC OA)
    const rawRange = this.namespace.addObject({
      nodeId: this.generateNodeId(`${pName}.Config.RawRange`),
      componentOf: configObject,
      browseName: 'RawRange',
      displayName: 'RawRange',
    });

    this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.Config.RawRange.MinimumValue`),
      componentOf: rawRange,
      browseName: 'MinimumValue',
      displayName: 'MinimumValue',
      dataType: DataType.Double,
      value: { dataType: DataType.Double, value: config.toleranceLimits.lsl },
    });

    this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.Config.RawRange.MaximumValue`),
      componentOf: rawRange,
      browseName: 'MaximumValue',
      displayName: 'MaximumValue',
      dataType: DataType.Double,
      value: { dataType: DataType.Double, value: config.toleranceLimits.usl },
    });

    // Buffer sub-object (required by WinCC OA for buffered data transfer)
    const bufferObject = this.namespace.addObject({
      nodeId: this.generateNodeId(`${pName}.Buffer`),
      componentOf: paramObject,
      browseName: 'Buffer',
      displayName: 'Buffer',
    });

    this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.Buffer.LenAck`),
      componentOf: bufferObject,
      browseName: 'LenAck',
      displayName: 'LenAck',
      dataType: DataType.UInt32,
      value: { dataType: DataType.UInt32, value: 0 },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.Buffer.LenWritten`),
      componentOf: bufferObject,
      browseName: 'LenWritten',
      displayName: 'LenWritten',
      dataType: DataType.UInt32,
      value: { dataType: DataType.UInt32, value: 0 },
      accessLevel: AccessLevelFlag.CurrentRead,
      userAccessLevel: AccessLevelFlag.CurrentRead,
    });

    this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.Buffer.SampleIndexBuffer`),
      componentOf: bufferObject,
      browseName: 'SampleIndexBuffer',
      displayName: 'SampleIndexBuffer',
      dataType: DataType.UInt32,
      arrayDimensions: [100],
      valueRank: 1,
      value: { dataType: DataType.UInt32, arrayType: VariantArrayType.Array, value: new Uint32Array(100) },
      accessLevel: AccessLevelFlag.CurrentRead,
      userAccessLevel: AccessLevelFlag.CurrentRead,
    });

    this.namespace.addVariable({
      nodeId: this.generateNodeId(`${pName}.Buffer.SampleValueBuffer`),
      componentOf: bufferObject,
      browseName: 'SampleValueBuffer',
      displayName: 'SampleValueBuffer',
      dataType: DataType.Double,
      arrayDimensions: [100],
      valueRank: 1,
      value: { dataType: DataType.Double, arrayType: VariantArrayType.Array, value: new Float64Array(100) },
      accessLevel: AccessLevelFlag.CurrentRead,
      userAccessLevel: AccessLevelFlag.CurrentRead,
    });

    // Store parameter reference
    this.parameters.set(config.index, {
      object: paramObject,
      sampleValue,
      sampleIndex,
      engValue,
      name: nameVar,
      parameterIndex: parameterIndexVar,
      enabled: enabledVar,
      physicalUnit: physicalUnitVar,
      // Config/Processing
      processingObject,
      processingFunction,
      processingWindowSize,
      // Config/ProcessingFilter
      processingFilterObject,
      filterType,
      filterOrder,
      filterLowCut,
      filterHighCut,
      filterBandType,
      // Config/SampleRate
      sampleRate: sampleRateVar,
    });

    // Set up value binding to simulator (only for enabled parameters)
    if (config.enabled) {
      this.bindToSimulator(config.index, sampleValue, sampleIndex, engValue);
    }
  }

  /**
   * Set up history read capability for a variable
   */
  private setupHistoryRead(variable: UAVariable, parameterIndex: number): void {
    const historyStore = this.historyStore;

    // Install history server capabilities
    variable.bindExtensionObject();

    // Override history read
    (variable as any)['$historicalDataConfiguration'] = {
      startOfArchive: new Date(Date.now() - 24 * 60 * 60 * 1000),
      startOfOnlineArchive: new Date(Date.now() - 24 * 60 * 60 * 1000),
    };

    // Set up historyRead handler
    const originalHistoryRead = (variable as any).historyRead?.bind(variable);
    (variable as any).historyRead = async (
      context: any,
      historyReadDetails: any,
      indexRange: NumericRange | null,
      dataEncoding: any,
      continuationPoint: Buffer | null
    ): Promise<HistoryReadResult> => {
      try {
        const startTime = historyReadDetails.startTime || new Date(0);
        const endTime = historyReadDetails.endTime || new Date();

        const data = historyStore.queryByTimeRange(parameterIndex, startTime, endTime);

        const dataValues = data.map((point) => new DataValue({
          value: new Variant({ dataType: DataType.Double, value: point.value }),
          sourceTimestamp: point.timestamp,
          serverTimestamp: point.timestamp,
          // Restore the per-sample quality that was historized (Good unless forced otherwise)
          statusCode: coerceStatusCode(point.statusCode ?? 0),
        }));

        const historyData = new HistoryData({ dataValues });

        return new HistoryReadResult({
          statusCode: StatusCodes.Good,
          historyData,
        });
      } catch (error) {
        console.error('History read error:', error);
        return new HistoryReadResult({
          statusCode: StatusCodes.BadInternalError,
        });
      }
    };
  }

  /**
   * Bind OPC UA variable to simulator updates
   */
  private bindToSimulator(
    parameterIndex: number,
    sampleValue: UAVariable,
    sampleIndex: UAVariable,
    engValue: UAVariable
  ): void {
    // Listen for EngValue updates (high frequency, default 100ms)
    // EngValue is the real-time signal and always keeps Good quality.
    this.simulator.on(`engValue:${parameterIndex}`, (data: { timestamp: Date; engValue: number }) => {
      engValue.setValueFromSource(
        new Variant({ dataType: DataType.Double, value: data.engValue }),
        StatusCodes.Good,
        data.timestamp
      );
    });

    // Listen for SPC sample updates (lower frequency, default 5s)
    this.simulator.on(`parameter:${parameterIndex}`, (dataPoint) => {
      // The forced quality (if any) applies to SampleValue only.
      const statusCode = resolveStatusCode(this.simulator.getQualityOverride(parameterIndex));

      // Update SampleValue (carries the forced quality)
      sampleValue.setValueFromSource(
        new Variant({ dataType: DataType.Double, value: dataPoint.value }),
        statusCode,
        dataPoint.timestamp
      );

      // Update SampleIndex (always Good)
      sampleIndex.setValueFromSource(
        new Variant({ dataType: DataType.UInt32, value: dataPoint.sampleIndex % 0xFFFFFFFF }),
        StatusCodes.Good,
        dataPoint.timestamp
      );

      // Store in history (only SPC samples are historized), keeping the forced quality
      // so a later HistoryRead returns the same StatusCode as the live value.
      this.historyStore.insertDataPoint({ ...dataPoint, statusCode: statusCode.value });
    });
  }

  /**
   * Re-apply the current SampleValue with the (possibly changed) forced quality.
   * Called when the quality override toggles so clients see the new StatusCode immediately,
   * without waiting for the next SPC emission (up to 5s). Only SampleValue carries the
   * forced quality; EngValue and SampleIndex always stay Good.
   */
  private reapplyQuality(parameterIndex: number): void {
    const param = this.parameters.get(parameterIndex);
    const state = this.simulator.getParameterState(parameterIndex);
    if (!param || !state) return;

    const statusCode = resolveStatusCode(this.simulator.getQualityOverride(parameterIndex));

    param.sampleValue.setValueFromSource(
      new Variant({ dataType: DataType.Double, value: state.sampleValue }),
      statusCode,
      new Date()
    );
  }


  /**
   * Generate a random station name with format "station-XXXXXX"
   */
  private generateStationName(): string {
    const randomHex = Math.floor(Math.random() * 0xFFFFFF).toString(16).padStart(6, '0').toUpperCase();
    return `station-${randomHex}`;
  }

  /**
   * Generate a serial number with format "SN-YYYYMMDD-XXXXXX"
   */
  private generateSerialNumber(): string {
    const date = new Date();
    const dateStr = date.getFullYear().toString() +
      (date.getMonth() + 1).toString().padStart(2, '0') +
      date.getDate().toString().padStart(2, '0');
    const randomHex = Math.floor(Math.random() * 0xFFFFFF).toString(16).padStart(6, '0').toUpperCase();
    return `SN-${dateStr}-${randomHex}`;
  }

  /**
   * Create Station object with state machine variables and methods
   * Conforms to XML NodeSet: Station/State, Station/Command, Station/Config
   */
  private createStationObject(): void {
    const objectsFolder = this.addressSpace.rootFolder.objects;
    const stationName = this.generateStationName();
    const serialNumber = this.generateSerialNumber();

    // Create Station object
    const stationObject = this.namespace.addObject({
      nodeId: this.generateNodeId('Station'),
      organizedBy: objectsFolder,
      browseName: 'Station',
      displayName: 'Station',
    });

    // Station/Name - auto-generated unique identifier
    const nameVar = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Name'),
      componentOf: stationObject,
      browseName: 'Name',
      displayName: 'Name',
      dataType: DataType.String,
      value: { dataType: DataType.String, value: stationName },
    });

    // Station/SerialNumber - auto-generated serial number
    const serialNumberVar = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.SerialNumber'),
      componentOf: stationObject,
      browseName: 'SerialNumber',
      displayName: 'SerialNumber',
      dataType: DataType.String,
      value: { dataType: DataType.String, value: serialNumber },
    });

    // Station/Manufacturer
    const manufacturerVar = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Manufacturer'),
      componentOf: stationObject,
      browseName: 'Manufacturer',
      displayName: 'Manufacturer',
      dataType: DataType.String,
      value: { dataType: DataType.String, value: 'OPC UA SPC Simulator' },
    });

    // Station/Heartbeat - writable by client for watchdog (UInt64 as per spec)
    const heartbeatVar = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Heartbeat'),
      componentOf: stationObject,
      browseName: 'Heartbeat',
      displayName: 'Heartbeat',
      dataType: DataType.UInt64,
      value: { dataType: DataType.UInt64, arrayType: VariantArrayType.Scalar, value: [0, 0] },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Station/HeartbeatAck - auto-copies Heartbeat value
    const heartbeatAckVar = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.HeartbeatAck'),
      componentOf: stationObject,
      browseName: 'HeartbeatAck',
      displayName: 'HeartbeatAck',
      dataType: DataType.UInt64,
      value: { dataType: DataType.UInt64, arrayType: VariantArrayType.Scalar, value: [0, 0] },
      accessLevel: AccessLevelFlag.CurrentRead,
      userAccessLevel: AccessLevelFlag.CurrentRead,
    });

    // Station/ExternalTimeReference (NodeSet v1.9, rôle « Référence de temps » côté WinCC OA) :
    // modèle étendu seulement, absent du firmware V19
    if (this.options.extendedConfig) {
      this.namespace.addVariable({
        nodeId: this.generateNodeId('Station.ExternalTimeReference'),
        componentOf: stationObject,
        browseName: 'ExternalTimeReference',
        displayName: 'ExternalTimeReference',
        dataType: DataType.DateTime,
        value: { dataType: DataType.DateTime, value: null },
        accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
        userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      });
    }

    // Bind Heartbeat -> HeartbeatAck copy mechanism
    heartbeatVar.on('value_changed', (dataValue) => {
      if (!this.heartbeatSimulationEnabled) return;
      heartbeatAckVar.setValueFromSource(
        new Variant({ dataType: DataType.UInt64, arrayType: VariantArrayType.Scalar, value: dataValue.value.value }),
        StatusCodes.Good,
        new Date()
      );
    });

    console.log(`Station name: ${stationName}`);
    console.log(`Serial number: ${serialNumber}`);

    // Create State sub-object (AcquisitionStateType)
    const stateObj = this.namespace.addObject({
      nodeId: this.generateNodeId('Station.State'),
      componentOf: stationObject,
      browseName: 'State',
      displayName: 'State',
    });

    // State/Value (UInt16) - acquisition status
    const statusValue = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.State.Value'),
      componentOf: stateObj,
      browseName: 'Value',
      displayName: 'Value',
      dataType: DataType.UInt16,
      value: { dataType: DataType.UInt16, value: this.stateMachine.getStatus() },
      accessLevel: AccessLevelFlag.CurrentRead,
      userAccessLevel: AccessLevelFlag.CurrentRead,
      minimumSamplingInterval: 0, // 0 = server decides, ensures subscription notifications
    });

    // State/StartedAt (DateTime)
    const startedAt = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.State.StartedAt'),
      componentOf: stateObj,
      browseName: 'StartedAt',
      displayName: 'StartedAt',
      dataType: DataType.DateTime,
      value: { dataType: DataType.DateTime, value: null },
      accessLevel: AccessLevelFlag.CurrentRead,
      userAccessLevel: AccessLevelFlag.CurrentRead,
      minimumSamplingInterval: 0,
    });

    // State/StoppedAt (DateTime)
    const stoppedAt = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.State.StoppedAt'),
      componentOf: stateObj,
      browseName: 'StoppedAt',
      displayName: 'StoppedAt',
      dataType: DataType.DateTime,
      value: { dataType: DataType.DateTime, value: null },
      accessLevel: AccessLevelFlag.CurrentRead,
      userAccessLevel: AccessLevelFlag.CurrentRead,
      minimumSamplingInterval: 0,
    });

    // Create Command sub-object with boolean commands
    const commandObject = this.namespace.addObject({
      nodeId: this.generateNodeId('Station.Command'),
      componentOf: stationObject,
      browseName: 'Command',
      displayName: 'Command',
    });

    // Command/Configure (Boolean)
    const configureCmd = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Command.Configure'),
      componentOf: commandObject,
      browseName: 'Configure',
      displayName: 'Configure',
      dataType: DataType.Boolean,
      value: { dataType: DataType.Boolean, value: false },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Command/Start (Boolean)
    const startCmd = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Command.Start'),
      componentOf: commandObject,
      browseName: 'Start',
      displayName: 'Start',
      dataType: DataType.Boolean,
      value: { dataType: DataType.Boolean, value: false },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Command/Stop (Boolean)
    const stopCmd = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Command.Stop'),
      componentOf: commandObject,
      browseName: 'Stop',
      displayName: 'Stop',
      dataType: DataType.Boolean,
      value: { dataType: DataType.Boolean, value: false },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Command/Reset (Boolean)
    const resetCmd = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Command.Reset'),
      componentOf: commandObject,
      browseName: 'Reset',
      displayName: 'Reset',
      dataType: DataType.Boolean,
      value: { dataType: DataType.Boolean, value: false },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Bind command variables to state machine (rising edge trigger)
    this.bindCommandVariable(configureCmd, () => {
      this.stateMachine.dispatch({ type: 'CONFIGURE' });
      // Simulate configuration (auto-complete after 1 second)
      setTimeout(() => {
        const error = this.checkConfiguration();
        this.writeConfigError(error);
        if (error) {
          this.stateMachine.dispatch({ type: 'CONFIGURATION_ERROR', error });
        } else {
          this.stateMachine.dispatch({ type: 'CONFIGURATION_DONE' });
        }
      }, 1000);
    });

    this.bindCommandVariable(startCmd, () => {
      this.stateMachine.dispatch({ type: 'START_ACQUISITION', trigger: TriggerType.UaCommand });
    });

    this.bindCommandVariable(stopCmd, () => {
      this.stateMachine.dispatch({ type: 'STOP_ACQUISITION', trigger: TriggerType.UaCommand });
    });

    this.bindCommandVariable(resetCmd, () => {
      this.stateMachine.dispatch({ type: 'RESET' });
    });

    // Create Config sub-object
    const configObject = this.namespace.addObject({
      nodeId: this.generateNodeId('Station.Config'),
      componentOf: stationObject,
      browseName: 'Config',
      displayName: 'Config',
    });

    // Config/StartCondition object
    const startCondition = this.namespace.addObject({
      nodeId: this.generateNodeId('Station.Config.StartCondition'),
      componentOf: configObject,
      browseName: 'StartCondition',
      displayName: 'StartCondition',
    });

    this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Config.StartCondition.Type'),
      componentOf: startCondition,
      browseName: 'Type',
      displayName: 'Type',
      dataType: DataType.UInt16,
      value: { dataType: DataType.UInt16, value: TriggerType.UaCommand },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Config.StartCondition.ParameterIndex'),
      componentOf: startCondition,
      browseName: 'ParameterIndex',
      displayName: 'ParameterIndex',
      dataType: DataType.UInt32,
      value: { dataType: DataType.UInt32, value: 0 },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Config/StopCondition object
    const stopCondition = this.namespace.addObject({
      nodeId: this.generateNodeId('Station.Config.StopCondition'),
      componentOf: configObject,
      browseName: 'StopCondition',
      displayName: 'StopCondition',
    });

    this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Config.StopCondition.Type'),
      componentOf: stopCondition,
      browseName: 'Type',
      displayName: 'Type',
      dataType: DataType.UInt16,
      value: { dataType: DataType.UInt16, value: TriggerType.UaCommand },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Config.StopCondition.ParameterIndex'),
      componentOf: stopCondition,
      browseName: 'ParameterIndex',
      displayName: 'ParameterIndex',
      dataType: DataType.UInt32,
      value: { dataType: DataType.UInt32, value: 0 },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Modèle étendu (--extended-config) : Threshold, Hysteresis et TimeDelay des conditions,
    // décrits par le modèle v1.8 / NodeSet v1.9 mais absents du firmware V19 réel (seuls Type et
    // ParameterIndex y existent). Sans l'option, leur écriture est refusée comme sur l'équipement.
    if (this.options.extendedConfig) {
      this.startThreshold = this.addConditionDouble(startCondition, 'Station.Config.StartCondition', 'Threshold');
      this.addConditionDouble(startCondition, 'Station.Config.StartCondition', 'Hysteresis');
      this.addConditionDouble(startCondition, 'Station.Config.StartCondition', 'TimeDelay');
      this.stopThreshold = this.addConditionDouble(stopCondition, 'Station.Config.StopCondition', 'Threshold');
      this.addConditionDouble(stopCondition, 'Station.Config.StopCondition', 'Hysteresis');
      this.addConditionDouble(stopCondition, 'Station.Config.StopCondition', 'TimeDelay');
    }

    // Create Metrics sub-object
    const metricsObject = this.namespace.addObject({
      nodeId: this.generateNodeId('Station.Metrics'),
      componentOf: stationObject,
      browseName: 'Metrics',
      displayName: 'Metrics',
    });

    const startupTime = new Date();

    // Metrics/CycleTime - cycle time in milliseconds (simulated)
    const cycleTimeVar = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Metrics.CycleTime'),
      componentOf: metricsObject,
      browseName: 'CycleTime',
      displayName: 'CycleTime',
      dataType: DataType.UInt32,
      value: { dataType: DataType.UInt32, value: 5000 }, // 5 seconds initial
      accessLevel: AccessLevelFlag.CurrentRead,
      userAccessLevel: AccessLevelFlag.CurrentRead,
      minimumSamplingInterval: 1000,
    });

    // Metrics/Info1 - random info value (simulated)
    const info1Var = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Metrics.Info1'),
      componentOf: metricsObject,
      browseName: 'Info1',
      displayName: 'Info1',
      dataType: DataType.Double,
      value: { dataType: DataType.Double, value: Math.random() * 100 },
      accessLevel: AccessLevelFlag.CurrentRead,
      userAccessLevel: AccessLevelFlag.CurrentRead,
      minimumSamplingInterval: 1000,
    });

    // Metrics/Info2 - info value (no simulation, static)
    const info2Var = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Metrics.Info2'),
      componentOf: metricsObject,
      browseName: 'Info2',
      displayName: 'Info2',
      dataType: DataType.Double,
      value: { dataType: DataType.Double, value: 0.0 },
    });

    // Metrics/StartupTime - server startup timestamp
    const startupTimeVar = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Metrics.StartupTime'),
      componentOf: metricsObject,
      browseName: 'StartupTime',
      displayName: 'StartupTime',
      dataType: DataType.DateTime,
      value: { dataType: DataType.DateTime, value: startupTime },
    });

    // Metrics/StorageFillPercentage - storage fill percentage (simulated)
    const storageFillPercentageVar = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Metrics.StorageFillPercentage'),
      componentOf: metricsObject,
      browseName: 'StorageFillPercentage',
      displayName: 'StorageFillPercentage',
      dataType: DataType.Double,
      value: { dataType: DataType.Double, value: 10.0 + Math.random() * 20 }, // 10-30% initial
      accessLevel: AccessLevelFlag.CurrentRead,
      userAccessLevel: AccessLevelFlag.CurrentRead,
      minimumSamplingInterval: 1000,
    });

    // Metrics/UpTimeSeconds - uptime in seconds since startup
    const upTimeSecondsVar = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Metrics.UpTimeSeconds'),
      componentOf: metricsObject,
      browseName: 'UpTimeSeconds',
      displayName: 'UpTimeSeconds',
      dataType: DataType.UInt32,
      value: { dataType: DataType.UInt32, value: 0 },
      accessLevel: AccessLevelFlag.CurrentRead,
      userAccessLevel: AccessLevelFlag.CurrentRead,
      minimumSamplingInterval: 1000,
    });

    // Create Context sub-object
    const contextObject = this.namespace.addObject({
      nodeId: this.generateNodeId('Station.Context'),
      componentOf: stationObject,
      browseName: 'Context',
      displayName: 'Context',
    });

    // Context/DoubleInfo1 - perpetual revolution 0-360° (simulated)
    const doubleInfo1Var = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Context.DoubleInfo1'),
      componentOf: contextObject,
      browseName: 'DoubleInfo1',
      displayName: 'DoubleInfo1',
      dataType: DataType.Double,
      value: { dataType: DataType.Double, value: 0.0 },
    });

    // Context/DoubleInfo2 - no simulation
    const doubleInfo2Var = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Context.DoubleInfo2'),
      componentOf: contextObject,
      browseName: 'DoubleInfo2',
      displayName: 'DoubleInfo2',
      dataType: DataType.Double,
      value: { dataType: DataType.Double, value: 0.0 },
    });

    // Context/DoubleInfo3 - no simulation
    const doubleInfo3Var = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Context.DoubleInfo3'),
      componentOf: contextObject,
      browseName: 'DoubleInfo3',
      displayName: 'DoubleInfo3',
      dataType: DataType.Double,
      value: { dataType: DataType.Double, value: 0.0 },
    });

    // Context/StringInfo1 - message d'erreur de configuration (rôle « configError » côté WinCC OA)
    this.stringInfo1 = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Context.StringInfo1'),
      componentOf: contextObject,
      browseName: 'StringInfo1',
      displayName: 'StringInfo1',
      dataType: DataType.String,
      value: { dataType: DataType.String, value: '' },
    });

    // Context/StringInfo2 - no simulation
    this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Context.StringInfo2'),
      componentOf: contextObject,
      browseName: 'StringInfo2',
      displayName: 'StringInfo2',
      dataType: DataType.String,
      value: { dataType: DataType.String, value: '' },
    });

    // Context/StringInfo3 - no simulation
    this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Context.StringInfo3'),
      componentOf: contextObject,
      browseName: 'StringInfo3',
      displayName: 'StringInfo3',
      dataType: DataType.String,
      value: { dataType: DataType.String, value: '' },
    });

    // Context/OperationId - writable by OPC UA client
    const operationIdVar = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Context.OperationId'),
      componentOf: contextObject,
      browseName: 'OperationId',
      displayName: 'OperationId',
      dataType: DataType.String,
      value: { dataType: DataType.String, value: '' },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Context/ProductionOrderId - writable by OPC UA client
    const productionOrderIdVar = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Context.ProductionOrderId'),
      componentOf: contextObject,
      browseName: 'ProductionOrderId',
      displayName: 'ProductionOrderId',
      dataType: DataType.String,
      value: { dataType: DataType.String, value: '' },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Context/RoutingId - writable by OPC UA client
    const routingIdVar = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Context.RoutingId'),
      componentOf: contextObject,
      browseName: 'RoutingId',
      displayName: 'RoutingId',
      dataType: DataType.String,
      value: { dataType: DataType.String, value: '' },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Context/SpecDouble1 - writable by OPC UA client
    const specDouble1Var = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Context.SpecDouble1'),
      componentOf: contextObject,
      browseName: 'SpecDouble1',
      displayName: 'SpecDouble1',
      dataType: DataType.Double,
      value: { dataType: DataType.Double, value: 0.0 },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Context/SpecDouble2 - writable by OPC UA client
    const specDouble2Var = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Context.SpecDouble2'),
      componentOf: contextObject,
      browseName: 'SpecDouble2',
      displayName: 'SpecDouble2',
      dataType: DataType.Double,
      value: { dataType: DataType.Double, value: 0.0 },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Context/SpecDouble3 - writable by OPC UA client
    const specDouble3Var = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Context.SpecDouble3'),
      componentOf: contextObject,
      browseName: 'SpecDouble3',
      displayName: 'SpecDouble3',
      dataType: DataType.Double,
      value: { dataType: DataType.Double, value: 0.0 },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Context/SpecString1 - writable by OPC UA client
    const specString1Var = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Context.SpecString1'),
      componentOf: contextObject,
      browseName: 'SpecString1',
      displayName: 'SpecString1',
      dataType: DataType.String,
      value: { dataType: DataType.String, value: '' },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Context/SpecString2 - writable by OPC UA client
    const specString2Var = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Context.SpecString2'),
      componentOf: contextObject,
      browseName: 'SpecString2',
      displayName: 'SpecString2',
      dataType: DataType.String,
      value: { dataType: DataType.String, value: '' },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Context/SpecString3 - writable by OPC UA client
    const specString3Var = this.namespace.addVariable({
      nodeId: this.generateNodeId('Station.Context.SpecString3'),
      componentOf: contextObject,
      browseName: 'SpecString3',
      displayName: 'SpecString3',
      dataType: DataType.String,
      value: { dataType: DataType.String, value: '' },
      accessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
      userAccessLevel: AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite,
    });

    // Start metrics and context simulation timer
    this.startMetricsSimulation(
      cycleTimeVar,
      info1Var,
      storageFillPercentageVar,
      upTimeSecondsVar,
      startupTime,
      doubleInfo1Var
    );

    // Store references
    this.stationNodes = {
      object: stationObject,
      name: nameVar,
      serialNumber: serialNumberVar,
      manufacturer: manufacturerVar,
      heartbeat: heartbeatVar,
      heartbeatAck: heartbeatAckVar,
      stateObject: stateObj,
      statusValue,
      startedAt,
      stoppedAt,
      commandObject,
      configureCmd,
      startCmd,
      stopCmd,
      resetCmd,
      metricsObject,
      cycleTime: cycleTimeVar,
      info1: info1Var,
      info2: info2Var,
      startupTime: startupTimeVar,
      storageFillPercentage: storageFillPercentageVar,
      upTimeSeconds: upTimeSecondsVar,
      contextObject,
      doubleInfo1: doubleInfo1Var,
      doubleInfo2: doubleInfo2Var,
      doubleInfo3: doubleInfo3Var,
      operationId: operationIdVar,
      productionOrderId: productionOrderIdVar,
      routingId: routingIdVar,
      specDouble1: specDouble1Var,
      specDouble2: specDouble2Var,
      specDouble3: specDouble3Var,
      specString1: specString1Var,
      specString2: specString2Var,
      specString3: specString3Var,
    };
  }

  /**
   * Start metrics simulation
   */
  private startMetricsSimulation(
    cycleTime: UAVariable,
    info1: UAVariable,
    storageFillPercentage: UAVariable,
    upTimeSeconds: UAVariable,
    startupTime: Date,
    doubleInfo1: UAVariable
  ): void {
    let revolutionAngle = 0; // 0-360° perpetual revolution

    // Update metrics every second
    this.metricsIntervalId = setInterval(() => {
      const now = new Date();

      // Update UpTimeSeconds (seconds since startup)
      const uptimeValue = Math.floor((Date.now() - startupTime.getTime()) / 1000);
      upTimeSeconds.setValueFromSource(
        new Variant({ dataType: DataType.UInt32, value: uptimeValue }),
        StatusCodes.Good,
        now
      );

      // Update Info1 with random value
      info1.setValueFromSource(
        new Variant({ dataType: DataType.Double, value: Math.random() * 100 }),
        StatusCodes.Good,
        now
      );

      // Update CycleTime with realistic variation (4.5-5.5 seconds) when acquiring
      if (this.stateMachine.getStatus() === AcquisitionStatus.AcquisitionStarted) {
        const cycleValue = 4500 + Math.random() * 1000; // 4500-5500 ms
        cycleTime.setValueFromSource(
          new Variant({ dataType: DataType.UInt32, value: Math.floor(cycleValue) }),
          StatusCodes.Good,
          now
        );
      }

      // Slowly increase storage fill percentage (realistic behavior) - skip if manual override
      if (this.storageFillOverride === null) {
        const currentFill = (storageFillPercentage.readValue().value.value as number) || 10;
        const newFill = Math.min(95, currentFill + 0.001); // Very slow increase
        storageFillPercentage.setValueFromSource(
          new Variant({ dataType: DataType.Double, value: newFill }),
          StatusCodes.Good,
          now
        );
      }

      // Update DoubleInfo1 - perpetual revolution 0-360°
      revolutionAngle = (revolutionAngle + 1) % 360; // 1° per second = full revolution in 6 minutes
      doubleInfo1.setValueFromSource(
        new Variant({ dataType: DataType.Double, value: revolutionAngle }),
        StatusCodes.Good,
        now
      );
    }, 1000);
  }

  /**
   * Bind a boolean command variable to trigger action on rising edge (false -> true)
   */
  private bindCommandVariable(variable: UAVariable, action: () => void): void {
    variable.on('value_changed', (dataValue) => {
      const value = dataValue.value.value as boolean;
      if (value === true) {
        action();
        // Auto-reset to false after action
        setTimeout(() => {
          variable.setValueFromSource(
            new Variant({ dataType: DataType.Boolean, value: false }),
            StatusCodes.Good,
            new Date()
          );
        }, 100);
      }
    });
  }


  /**
   * Bind state machine events to OPC UA variables
   */
  private bindStateMachine(): void {
    if (!this.stationNodes) return;

    const nodes = this.stationNodes;

    // Listen for state changes
    this.stateMachine.on('stateChanged', (event: {
      previousStatus: AcquisitionStatus;
      newStatus: AcquisitionStatus;
      state: { startedAt: Date | null; stoppedAt: Date | null };
    }) => {
      const now = new Date();

      // Update status value
      nodes.statusValue.setValueFromSource(
        new Variant({ dataType: DataType.UInt16, value: event.newStatus }),
        StatusCodes.Good,
        now
      );

      // Update timestamps
      nodes.startedAt.setValueFromSource(
        new Variant({ dataType: DataType.DateTime, value: event.state.startedAt }),
        StatusCodes.Good,
        now
      );

      nodes.stoppedAt.setValueFromSource(
        new Variant({ dataType: DataType.DateTime, value: event.state.stoppedAt }),
        StatusCodes.Good,
        now
      );

      console.log(`Station state: ${this.stateMachine.getStatusName()}`);
    });

    // Control simulation based on acquisition state
    this.stateMachine.on('acquisitionStarted', () => {
      console.log('Acquisition started - simulation active');
    });

    this.stateMachine.on('acquisitionStopped', () => {
      console.log('Acquisition stopped');
    });
  }

  /**
   * Get parameter by index
   */
  getParameter(index: number): CCParameter | undefined {
    return this.parameters.get(index);
  }

  /**
   * Get namespace
   */
  getNamespace(): Namespace {
    return this.namespace;
  }

  /**
   * Get station nodes
   */
  getStationNodes(): StationNodes | null {
    return this.stationNodes;
  }

  /**
   * Get state machine
   */
  getStateMachine(): StationStateMachine {
    return this.stateMachine;
  }

  /**
   * Stop all intervals (call before server shutdown)
   */
  dispose(): void {
    if (this.metricsIntervalId) {
      clearInterval(this.metricsIntervalId);
      this.metricsIntervalId = null;
    }
  }
}
