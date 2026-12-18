/**
 * Typed Tauri IPC bridge for the Surgical Lab backend (`src-tauri/src/lab.rs`).
 */
import { invoke } from '@tauri-apps/api/core';
import type {
  LabBranchBundle,
  LabBranchData,
  LabBranchOverview,
  LabCaptureAnchorRequest,
  LabCaptureUlogRequest,
  LabCaptureUlogResponse,
  LabCase,
  LabCommonComparison,
  LabCreateCaseRequest,
  LabEpochDetailPair,
  LabFocusWindow,
  LabPatchRule,
  LabRunBranchRequest,
  LabStatusResponse,
  LabSweepRequest,
  LabSweepResponse,
  TruthSourceConfig,
} from '../../contracts';
import { isDesktop } from './files';

export const labClient = {
  async status(): Promise<LabStatusResponse> {
    if (!isDesktop()) {
      return {
        engineSupported: false,
        engineVersion: '浏览器预览',
        engineBuildId: '',
        engineReason: '浏览器预览模式下可使用内置动态 RTK / PPP-RTK 交互演示案例；桌面版支持真实 IPSPOS 引擎。',
        cases: [],
      };
    }
    return invoke<LabStatusResponse>('lab_status');
  },

  async createCase(request: LabCreateCaseRequest): Promise<LabCase> {
    return invoke<LabCase>('lab_create_case', { request });
  },

  async runBaseline(caseId: string, focusWindow?: LabFocusWindow | null): Promise<LabCase> {
    return invoke<LabCase>('lab_run_baseline', { caseId, focusWindow: focusWindow ?? null });
  },

  async runBranch(request: LabRunBranchRequest): Promise<LabCase> {
    return invoke<LabCase>('lab_run_branch', { request });
  },

  async captureAnchor(request: LabCaptureAnchorRequest): Promise<LabCase> {
    return invoke<LabCase>('lab_capture_anchor', { request });
  },

  async deleteAnchor(caseId: string, anchorId: string): Promise<LabCase> {
    return invoke<LabCase>('lab_delete_anchor', { caseId, anchorId });
  },

  async cancelRun(caseId: string, branchId: string): Promise<void> {
    return invoke<void>('lab_cancel_run', { caseId, branchId });
  },

  async pollCase(caseId: string): Promise<LabCase> {
    return invoke<LabCase>('lab_poll_case', { caseId });
  },

  async branchOverview(caseId: string, branchId: string): Promise<LabBranchOverview> {
    return invoke<LabBranchOverview>('lab_branch_overview', { caseId, branchId });
  },

  async branchCompare(params: {
    caseId: string;
    activeBranchId: string;
    compareBranchId: string;
  }): Promise<LabCommonComparison> {
    return invoke<LabCommonComparison>('lab_branch_compare', {
      caseId: params.caseId,
      activeBranchId: params.activeBranchId,
      compareBranchId: params.compareBranchId,
    });
  },

  async branchWindow(params: {
    caseId: string;
    branchId: string;
    startIdx?: number;
    count?: number;
    alignWeek?: number;
    alignTow?: number;
  }): Promise<LabBranchData> {
    return invoke<LabBranchData>('lab_branch_window', {
      caseId: params.caseId,
      branchId: params.branchId,
      startIdx: params.startIdx ?? null,
      count: params.count ?? null,
      alignWeek: params.alignWeek ?? null,
      alignTow: params.alignTow ?? null,
    });
  },

  async branchData(caseId: string, branchId: string): Promise<LabBranchData> {
    return invoke<LabBranchData>('lab_branch_data', { caseId, branchId });
  },

  async branchBundle(params: {
    caseId: string;
    activeBranchId: string;
    compareBranchId?: string | null;
    startIdx?: number;
    count?: number;
    playheadWeek?: number | null;
    playheadTow?: number | null;
  }): Promise<LabBranchBundle> {
    return invoke<LabBranchBundle>('lab_branch_bundle', {
      caseId: params.caseId,
      activeBranchId: params.activeBranchId,
      compareBranchId: params.compareBranchId ?? null,
      startIdx: params.startIdx ?? null,
      count: params.count ?? null,
      playheadWeek: params.playheadWeek ?? null,
      playheadTow: params.playheadTow ?? null,
    });
  },

  async warmWorker(params: { caseId: string; anchorId?: string | null; maxEpochs?: number | null }): Promise<void> {
    if (!isDesktop()) return;
    return invoke<void>('lab_warm_worker', {
      caseId: params.caseId,
      anchorId: params.anchorId ?? null,
      maxEpochs: params.maxEpochs ?? null,
    });
  },

  async epochDetail(params: {
    caseId: string;
    activeBranchId: string;
    compareBranchId?: string | null;
    epochIdx: number;
    week: number;
    tow: number;
  }): Promise<LabEpochDetailPair> {
    return invoke<LabEpochDetailPair>('lab_epoch_detail', {
      caseId: params.caseId,
      activeBranchId: params.activeBranchId,
      compareBranchId: params.compareBranchId ?? null,
      epochIdx: params.epochIdx,
      week: params.week,
      tow: params.tow,
    });
  },

  async manageBranch(params: {
    caseId: string;
    action: 'create' | 'fork' | 'rename' | 'delete';
    branchId?: string;
    name?: string;
    anchorId?: string;
    rules?: LabPatchRule[];
    patchText?: string;
  }): Promise<LabCase> {
    return invoke<LabCase>('lab_manage_branch', {
      caseId: params.caseId,
      action: params.action,
      branchId: params.branchId ?? null,
      name: params.name ?? null,
      anchorId: params.anchorId ?? null,
      rules: params.rules ?? null,
      patchText: params.patchText ?? null,
    });
  },

  async updateCase(params: {
    caseId: string;
    referenceXyz?: [number, number, number] | null;
    updateReference?: boolean;
    referenceTruth?: TruthSourceConfig | null;
    updateReferenceTruth?: boolean;
    focusWindow?: LabFocusWindow | null;
    updateFocusWindow?: boolean;
    activeBranchId?: string;
    compareBranchId?: string;
  }): Promise<LabCase> {
    return invoke<LabCase>('lab_update_case', {
      caseId: params.caseId,
      referenceXyz: params.updateReference ? (params.referenceXyz ?? null) : undefined,
      referenceTruth: params.updateReferenceTruth ? (params.referenceTruth ?? null) : undefined,
      focusWindow: params.updateFocusWindow ? (params.focusWindow ?? null) : undefined,
      activeBranchId: params.activeBranchId ?? null,
      compareBranchId: params.compareBranchId ?? null,
    });
  },

  async runSweep(request: LabSweepRequest): Promise<LabSweepResponse> {
    return invoke<LabSweepResponse>('lab_run_sweep', { request });
  },

  async captureUlog(request: LabCaptureUlogRequest): Promise<LabCaptureUlogResponse> {
    return invoke<LabCaptureUlogResponse>('lab_capture_ulog', { request });
  },

  async openFolder(path: string): Promise<void> {
    return invoke<void>('lab_open_folder', { path });
  },

  async deleteCase(caseId: string): Promise<void> {
    return invoke<void>('lab_delete_case', { caseId });
  },
};
