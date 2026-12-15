import { deliverDispatchEmails } from "../email/outbox";
import { emailReady } from "../email/send";
import { orderNotificationWorker } from "./orderNotificationWorker";

export default orderNotificationWorker("email", emailReady, deliverDispatchEmails);
