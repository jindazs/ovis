/** Direct APNs notifications for the native Ovis client. */
export type ApnsEnvironment = "production" | "sandbox";
export interface ApnsUsageSettings {
  enabled: boolean;
  warning_enabled: boolean;
  warning_percent: number;
  limit_enabled: boolean;
  reset_enabled: boolean;
  language: "ja" | "en";
}
export type ApnsDisabledReason = "not_configured" | "config_invalid" | "key_unreadable" | "key_not_regular" | "key_owner" | "key_permissions" | "key_in_repository" | "key_invalid";
export interface ApnsStatus {
  configured: boolean;
  reason?: ApnsDisabledReason;
  topic?: string;
  environments: ApnsEnvironment[];
  registered?: boolean;
  devices?: number;
}
export interface ApnsRegisterBody {
  token: string;
  environment: ApnsEnvironment;
  bundle_id?: string;
  settings?: Partial<ApnsUsageSettings>;
}
export interface ApnsDeleteBody { token: string }
export interface ApnsTestBody { token: string }
export interface ApnsDelivery { delivered: boolean; status?: number; reason?: string }
