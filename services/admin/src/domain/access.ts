import { z } from "zod";

export const OperatorRoleSchema = z.enum(["VIEWER", "SUPPORT", "FINANCE", "ADMIN"]);
export type OperatorRole = z.infer<typeof OperatorRoleSchema>;

/** read: status views. support: driver approval and user data. finance: money commands. audit: the audit log. */
export type Permission = "read" | "support" | "finance" | "audit";

export const PERMISSIONS: Readonly<Record<OperatorRole, readonly Permission[]>> = {
  VIEWER: ["read"],
  SUPPORT: ["read", "support"],
  FINANCE: ["read", "finance"],
  ADMIN: ["read", "support", "finance", "audit"],
};

export interface Operator {
  subject: string;
  name: string;
  role: OperatorRole;
}

export const can = (operator: Operator, permission: Permission) => PERMISSIONS[operator.role].includes(permission);
