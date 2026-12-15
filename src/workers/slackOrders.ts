import { deliverSlackPosts, slackReady } from "../slackOrders";
import { orderNotificationWorker } from "./orderNotificationWorker";

export default orderNotificationWorker("slack", slackReady, deliverSlackPosts);
