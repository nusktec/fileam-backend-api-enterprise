import { Response } from "express";
import { IRequest } from "../../../interfaces/CustomRequest";
import { sendResult } from "../../utils/controllerHelpers";
import { replyWithError } from "../../utils/replyError";
import { featuresNotificationService } from "../services/notificationService";

export async function listNotifications(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const data = await featuresNotificationService.list(req.user!.id, {
      page: req.query.page,
      limit: req.query.limit,
      unreadOnly: req.query.unreadOnly,
    });
    sendResult(res, "Notifications retrieved", data);
  } catch (error) {
    replyWithError(res, error, "Failed to list notifications");
  }
}

export async function getUnreadNotificationCount(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const data = await featuresNotificationService.unreadCount(req.user!.id);
    sendResult(res, "Unread count retrieved", data);
  } catch (error) {
    replyWithError(res, error, "Failed to get unread count");
  }
}

export async function markNotificationRead(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    await featuresNotificationService.markRead(
      req.user!.id,
      String(req.params.notificationId),
    );
    res
      .status(200)
      .json({ status: true, message: "Notification marked as read" });
  } catch (error) {
    replyWithError(res, error, "Failed to mark notification as read");
  }
}

export async function markAllNotificationsRead(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const data = await featuresNotificationService.markAllRead(req.user!.id);
    sendResult(res, "All notifications marked as read", data);
  } catch (error) {
    replyWithError(res, error, "Failed to mark notifications as read");
  }
}
