import { prisma } from "../config/database";

export async function userHasPayroll(userId: string): Promise<boolean> {
  const count = await prisma.employee.count({ where: { userId } });
  return count > 0;
}

/** PAYE applies to the PAYEE persona and to anyone who runs payroll. */
export function isPayeApplicable(personaPaye: boolean, hasPayroll: boolean): boolean {
  return personaPaye || hasPayroll;
}
