import type { Prisma } from "@prisma/client";
import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../../config/database";
import { INVENTORY_MOVEMENT_TYPES } from "../../constants/inventory";
import { ledgerPostingService } from "../../services/ledgerPostingService";
import { HttpReplyError } from "../../utils/httpReplyError";
import { normalizeMoneyAmount } from "../../utils/monetaryAmount";

export type CostMovement = {
  type: string;
  quantityDelta: unknown;
  acquisitionCost?: unknown;
  inventorySaleId?: string | null;
  createdAt: Date;
};

const INBOUND: string[] = [
  INVENTORY_MOVEMENT_TYPES.OPENING,
  INVENTORY_MOVEMENT_TYPES.RESTOCK,
  INVENTORY_MOVEMENT_TYPES.ADJUSTMENT_IN,
];

export function isInboundMovement(type: string): boolean {
  return INBOUND.includes(type);
}

/** Weighted-average unit cost of stock on hand, including acquisition costs. */
export function carryingUnitCost(
  purchaseCost: number,
  movements: CostMovement[],
): number {
  const ordered = [...movements].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
  );
  let qtyOnHand = 0;
  let carrying = 0;
  let pending = 0;
  let lastUnit = purchaseCost;
  for (const m of ordered) {
    const qty = Math.abs(Number(m.quantityDelta ?? 0));
    const acq = Number(m.acquisitionCost ?? 0);
    if (isInboundMovement(m.type)) {
      if (qty <= 0) {
        pending += acq;
        continue;
      }
      if (m.inventorySaleId) {
        carrying += qty * (qtyOnHand > 0 ? carrying / qtyOnHand : lastUnit);
      } else {
        carrying += qty * purchaseCost + acq + pending;
        pending = 0;
      }
      qtyOnHand += qty;
      lastUnit = carrying / qtyOnHand;
    } else if (qty > 0 && qtyOnHand > 0) {
      const take = Math.min(qtyOnHand, qty);
      lastUnit = carrying / qtyOnHand;
      carrying -= take * lastUnit;
      qtyOnHand -= take;
      if (qtyOnHand <= 0) {
        qtyOnHand = 0;
        carrying = 0;
      }
    }
  }
  return normalizeMoneyAmount(qtyOnHand > 0 ? carrying / qtyOnHand : purchaseCost);
}

type CostedItem = {
  id: string;
  purchaseCost: Decimal;
  directAcquisitionCost: Decimal;
};

export async function itemUnitCost(
  db: Prisma.TransactionClient | typeof prisma,
  item: CostedItem,
): Promise<number> {
  const cost = Number(item.purchaseCost);
  if (Number(item.directAcquisitionCost) <= 0) return cost;
  const movements = await db.inventoryMovement.findMany({
    where: { inventoryItemId: item.id },
  });
  return carryingUnitCost(cost, movements);
}

export async function unitCostsByItem(
  userId: string,
  items: CostedItem[],
): Promise<Map<string, number>> {
  const map = new Map(items.map((i) => [i.id, Number(i.purchaseCost)]));
  const costed = items.filter((i) => Number(i.directAcquisitionCost) > 0);
  if (costed.length === 0) return map;
  const movements = await prisma.inventoryMovement.findMany({
    where: { userId, inventoryItemId: { in: costed.map((i) => i.id) } },
  });
  for (const item of costed) {
    map.set(
      item.id,
      carryingUnitCost(
        Number(item.purchaseCost),
        movements.filter((m) => m.inventoryItemId === item.id),
      ),
    );
  }
  return map;
}

/** Takes cost recorded against an empty opening receipt for the next receipt. */
export async function takePendingAcquisitionCost(
  tx: Prisma.TransactionClient,
  inventoryItemId: string,
): Promise<number> {
  const where = { inventoryItemId, quantityDelta: 0, acquisitionCost: { gt: 0 } };
  const agg = await tx.inventoryMovement.aggregate({
    where,
    _sum: { acquisitionCost: true },
  });
  const pending = Number(agg._sum.acquisitionCost ?? 0);
  if (pending > 0) {
    await tx.inventoryMovement.updateMany({ where, data: { acquisitionCost: 0 } });
  }
  return pending;
}

/** Applies an edited total acquisition cost to the receipts and the ledger. */
export async function setItemAcquisitionCost(
  userId: string,
  item: CostedItem,
  target: number,
): Promise<void> {
  const total = normalizeMoneyAmount(target);
  const delta = normalizeMoneyAmount(total - Number(item.directAcquisitionCost));
  if (delta === 0) return;
  const receipts = await prisma.inventoryMovement.findMany({
    where: {
      userId,
      inventoryItemId: item.id,
      inventorySaleId: null,
      type: { in: INBOUND },
    },
    orderBy: { createdAt: "desc" },
  });
  if (receipts.length === 0) {
    throw new HttpReplyError(400, "Record stock before adding acquisition costs");
  }
  await prisma.$transaction(async (tx) => {
    let posted = 0;
    if (delta > 0) {
      const receipt = receipts.find((m) => Number(m.quantityDelta) > 0) ?? receipts[0]!;
      await tx.inventoryMovement.update({
        where: { id: receipt.id },
        data: { acquisitionCost: { increment: new Decimal(delta) } },
      });
      if (Number(receipt.quantityDelta) > 0) posted = delta;
    } else {
      let left = -delta;
      for (const m of receipts) {
        const take = Math.min(left, Number(m.acquisitionCost));
        if (take <= 0) continue;
        await tx.inventoryMovement.update({
          where: { id: m.id },
          data: { acquisitionCost: { decrement: new Decimal(take) } },
        });
        if (Number(m.quantityDelta) > 0) posted -= take;
        left = normalizeMoneyAmount(left - take);
      }
    }
    await tx.inventoryItem.update({
      where: { id: item.id },
      data: { directAcquisitionCost: new Decimal(total) },
    });
    await ledgerPostingService.postInventoryCostAdjustment(
      userId,
      item.id,
      normalizeMoneyAmount(posted),
      new Date(),
      tx,
    );
  });
}
