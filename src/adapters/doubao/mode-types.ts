export type DoubaoMode = "web" | "cli";
export type DoubaoCliPermissionMode = "ask_always" | "ask_risky" | "always_allow";

export interface DoubaoModeConfig {
  mode: DoubaoMode;
  cli_model: string | null;
  cli_permission_mode: DoubaoCliPermissionMode;
  updated_at: number | null;
}

export interface DoubaoModePatch {
  mode?: DoubaoMode;
  cli_model?: string | null;
  cli_permission_mode?: DoubaoCliPermissionMode;
}

export type DoubaoInstallProgress = {
  stage: "idle" | "checking" | "installing" | "verifying" | "done" | "failed";
  message: string;
  elapsed: number;
  downloadPercent?: number;
};
