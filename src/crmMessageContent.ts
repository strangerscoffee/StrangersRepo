// Copy for the approved CRM occasions. Inputs come from verified source records or are left empty.
export type MessageChannel = "email" | "sms" | "rcs" | "whatsapp" | "push";

export interface MessageValues {
  firstName: string;
  businessName: string;
  locationName: string;
  productName: string;
  productVariant: string;
  basketConfirmed: boolean;
  orderReference: string;
  dispatchConfirmed: boolean;
  dispatchCarrier: string;
  invoiceReference: string;
  invoiceBalance: string;
  invoiceDueDate: string;
  carrierQueryRecorded: boolean;
  links: {
    shop: string;
    coffeeFinder?: string;
    product?: string;
    basket?: string;
    brewGuide: string;
    account?: string;
    order?: string;
    wholesaleAccount: string;
    invoice?: string;
    contact?: string;
  };
}

type Hero = "brazil-fazenda-bom-jesus-natural-3" | "house-blend" | "roastery" | "brew-v60";
type Action = { label: string; url: string };
export interface MessageCopy {
  subject: string;
  preheader: string;
  headline: string;
  paragraphs: string[];
  action?: Action;
  hero?: Hero;
  recipe?: boolean;
  sms?: string;
  rcs?: string;
  whatsapp?: string;
  push?: { title: string; body: string };
}

export interface MessageOccasion {
  id: string;
  label: string;
  group: string;
  channels: MessageChannel[];
  marketing: boolean;
  description: string;
}

interface MessageTemplate extends MessageOccasion {
  copy: (values: MessageValues) => MessageCopy;
}

const everyChannel: MessageChannel[] = ["email", "sms", "rcs", "whatsapp", "push"];
const marketing = "Retail marketing";
const service = "Customer service";
const wholesale = "Wholesale care";
const hi = (v: MessageValues) => v.firstName ? `Hi ${v.firstName},` : "Hello,";
const action = (label: string, url?: string): Action | undefined => url ? { label, url } : undefined;
const shop = (v: MessageValues, label: string) => action(label, v.links.shop);
const again = (v: MessageValues, label: string) => action(label, v.links.product ?? v.links.shop);
const brazilHero = (v: MessageValues): Hero => /\bbom jesus\b/i.test(v.productName) ? "brazil-fazenda-bom-jesus-natural-3" : "roastery";
const houseHero = (v: MessageValues): Hero => /\bhouse (?:espresso|blend)\b/i.test(v.productName) ? "house-blend" : "roastery";
const variant = (v: MessageValues) => v.productName && v.productVariant
  ? `Your last bag was ${v.productName} (${v.productVariant}).` : "";

export const crmHeroAlt: Record<Hero, string> = {
  "brazil-fazenda-bom-jesus-natural-3": "Rows of coffee trees at Fazenda Bom Jesus in Brazil",
  "house-blend": "Strangers house coffee",
  roastery: "Inside the Strangers Coffee roastery in Norwich",
  "brew-v60": "Filter coffee brewing at Strangers",
};

export const messageTemplates: MessageTemplate[] = [
  {
    id: "second-order", label: "First to second order", group: marketing, channels: everyChannel, marketing: true,
    description: "A reminder for an opted-in first-time buyer, using the coffee they actually ordered when available.",
    copy(v) {
      const coffee = v.productName;
      return {
        subject: coffee ? `Another bag of ${coffee}?` : "Coffee for your next brew",
        preheader: "Find a bag for your next brew from our Norwich roastery.",
        headline: "Keep a good thing brewing.",
        paragraphs: [
          hi(v),
          coffee
            ? `If your first bag of ${coffee} is nearly finished, you can find your next coffee from our roastery in Norwich.`
            : "If you’re down to the last few cups, take a look at the coffees we roast in Norwich.",
          variant(v) || "Choose the size and grind that suit the way you brew.",
        ],
        action: again(v, "Find your next bag"), hero: brazilHero(v),
        sms: coffee ? `Enjoyed ${coffee}? Find your next bag from our Norwich roastery.` : "Enjoyed your coffee? Find your next bag from our Norwich roastery.",
        rcs: coffee ? `Enjoyed your first bag of ${coffee}? Find your next coffee and choose the size and grind that suit you.` : "Enjoyed your coffee? Choose a bag and grind for your next brew.",
        whatsapp: `${hi(v)} Hope you enjoyed ${coffee || "your coffee"}. If you’re getting low, here’s where to choose your next bag.`,
        push: { title: coffee ? `Another bag of ${coffee}?` : "Another bag of coffee?", body: "Find a bag for your next brew." },
      };
    },
  },
  {
    id: "refill", label: "Coffee refill", group: marketing, channels: everyChannel, marketing: true,
    description: "A top-up reminder for an opted-in repeat buyer. Uses their last bag only when it is known.",
    copy(v) {
      const coffee = v.productName;
      return {
        subject: coffee ? `Running low on ${coffee}?` : "Running low on coffee?",
        preheader: "A quick way back to your usual brew.",
        headline: "Top up your usual.",
        paragraphs: [
          hi(v),
          coffee
            ? `If you’re down to the last few cups of ${coffee}, you can check the shop for your next bag.`
            : "If you’re down to the last few cups, browse our Norwich-roasted coffees for your next bag.",
          variant(v) || "You can choose your size and grind in the shop.",
        ],
        action: again(v, v.links.product && coffee ? `Shop ${coffee}` : "Find your next bag"), hero: houseHero(v),
        sms: coffee ? `Running low on ${coffee}? Check the shop for your next bag.` : "Running low? Find your next bag of coffee.",
        rcs: coffee ? `Time to top up ${coffee}? Check the available sizes and grinds.` : "Time to top up? Look for your usual coffee in the shop.",
        whatsapp: `${hi(v)} Just a heads-up if you’re nearly out of ${coffee || "coffee"}. Here’s where you can look for your next bag.`,
        push: { title: "Time for a top-up?", body: coffee ? `Find your next bag of ${coffee}.` : "Find your usual coffee in the shop." },
      };
    },
  },
  {
    id: "welcome", label: "Welcome", group: marketing, channels: ["email", "sms", "push"], marketing: true,
    description: "A welcome after marketing permission is recorded for this channel.",
    copy(v) {
      return {
        subject: "Hello from the Strangers roastery",
        preheader: "Find a coffee for the way you like to brew.",
        headline: "Welcome to Strangers.",
        paragraphs: [
          hi(v),
          "Thanks for joining us. We roast in Norwich, with coffees for everything from espresso to cafetière.",
          "If you’re choosing your first bag, start with how you make your coffee and the flavours you like.",
        ],
        action: action("Find your coffee", v.links.coffeeFinder ?? v.links.shop), hero: "roastery",
        sms: "Welcome to Strangers. Find a first bag that suits how you brew, from espresso to cafetière.",
        push: { title: "Welcome to Strangers", body: "Find a first bag that fits the way you brew." },
      };
    },
  },
  {
    id: "winback", label: "Win back", group: marketing, channels: ["email", "sms"], marketing: true,
    description: "A roastery update for an opted-in previous buyer who has not ordered recently.",
    copy(v) {
      return {
        subject: "Something fresh for your next brew",
        preheader: "See what’s available from our Norwich roastery.",
        headline: "Fancy trying something different?",
        paragraphs: [
          hi(v),
          "If you’re looking for your next bag, browse the coffees we roast in Norwich. There’s a starting point for a mellow cup, a brighter filter or a classic espresso.",
          "You can compare tasting notes and choose the grind that suits your brewer.",
        ],
        action: shop(v, "See the current coffees"), hero: "roastery",
        sms: "Fancy trying a different coffee? See what’s available from the Strangers roastery in Norwich.",
      };
    },
  },
  {
    id: "basket", label: "Abandoned basket", group: marketing, channels: everyChannel, marketing: true,
    description: "A reminder for an opted-in shopper. Saved-basket wording needs a confirmed basket.",
    copy(v) {
      const saved = v.basketConfirmed && v.links.basket;
      const coffee = v.productName ? `your ${v.productName}` : "your coffee";
      const line = saved
        ? `If you’d still like to try ${coffee}, you can return to your basket and check the size and grind before ordering.`
        : "Still choosing a coffee? You can compare the options in the shop and pick a size and grind before ordering.";
      return {
        subject: saved && v.productName ? `Still thinking about ${v.productName}?` : "Still choosing a coffee?",
        preheader: saved ? "You can pick up where you left off." : "Take another look at our Norwich-roasted coffees.",
        headline: saved ? "Your basket is here when you need it." : "Find a coffee when you’re ready.",
        paragraphs: [hi(v), line],
        action: saved ? action("Return to your basket", saved) : shop(v, "Browse coffees"),
        hero: saved ? brazilHero(v) : "roastery",
        sms: saved ? "Want to carry on with your order? You can review your saved basket." : "Still choosing a coffee? Take another look at our shop.",
        rcs: line,
        whatsapp: `${hi(v)} ${saved ? "You can return to your basket whenever you’re ready." : "If you’re still deciding, here’s where to browse the coffees."}`,
        push: saved
          ? { title: "Pick up where you left off", body: "Review your saved coffee selection." }
          : { title: "Still choosing a coffee?", body: "Browse coffee from the Strangers roastery." },
      };
    },
  },
  {
    id: "vip", label: "VIP thank-you", group: marketing, channels: everyChannel, marketing: true,
    description: "A thank-you with a coffee recommendation for an opted-in regular.",
    copy(v) {
      const coffee = v.productName;
      return {
        subject: "A thank-you from the roastery",
        preheader: "Thanks for making Strangers part of your mornings.",
        headline: "Thanks for brewing with us.",
        paragraphs: [
          hi(v),
          "Thanks for making our coffee part of your routine. It means a lot to the team in Norwich.",
          coffee ? `If you fancy trying something different, take a look at ${coffee}.` : "If you fancy trying something different, compare the tasting notes in our current selection.",
        ],
        action: again(v, v.links.product && coffee ? `Meet ${coffee}` : "Explore the coffee selection"), hero: "brew-v60",
        sms: "Thanks for brewing with us. If you fancy a change, look through the coffees from our Norwich roastery.",
        rcs: coffee ? `Thanks for brewing with us. If you fancy a change, take a look at ${coffee}.` : "Thanks for brewing with us. Take a look at our coffees if you fancy a change.",
        whatsapp: `${hi(v)} A quick thanks from the roastery. ${coffee ? `If you’re changing up your brew, take a look at ${coffee}.` : "If you’re changing up your brew, see what’s in the shop."}`,
        push: { title: "A thanks from the roastery", body: coffee ? `Take a look at ${coffee}.` : "Explore the coffees we roast in Norwich." },
      };
    },
  },
  {
    id: "general", label: "General campaign", group: marketing, channels: everyChannel, marketing: true,
    description: "A roastery update for subscribers with recorded permission on the selected channel.",
    copy(v) {
      return {
        subject: "A note from the Norwich roastery",
        preheader: "A few coffees to explore for your next brew.",
        headline: "This month at the roastery.",
        paragraphs: [
          hi(v),
          "If you’re choosing a bag for yourself or someone else, take a look through the coffees we roast in Norwich.",
          "The shop lets you compare tasting notes and find a coffee for the way you like to brew.",
        ],
        action: shop(v, "Browse the coffees"), hero: "roastery",
        sms: "A note from Norwich. Explore the coffees from our roastery and find a bag for your next brew.",
        rcs: "See the latest coffee selection from our Norwich roastery. Compare tasting notes and choose your next bag.",
        whatsapp: `${hi(v)} A quick note from Norwich. Here’s our coffee selection if you’re looking for something for your next brew.`,
        push: { title: "A note from Norwich", body: "Explore the coffees from the Strangers roastery." },
      };
    },
  },
  {
    id: "brew-guide", label: "First brew guide", group: service, channels: ["email", "whatsapp"], marketing: false,
    description: "A practical coffee recipe after a first delivery, with the order’s coffee when it is known.",
    copy(v) {
      return {
        subject: "A brew guide for your coffee",
        preheader: "A starting point for a V60, with a simple ratio and 30-second bloom.",
        headline: "Let’s brew your first cup.",
        paragraphs: [
          hi(v),
          `If you brew with a V60${v.productName ? ` and want to try it with ${v.productName}` : ""}, start with 15 g of coffee and 250 g of water. Rinse the paper, wet the grounds and wait 30 seconds.`,
          "Pour the rest of the water slowly in circles. Taste when it’s cooled a little, then adjust the ratio next time to suit you.",
        ],
        action: action("Open the brew guides", v.links.brewGuide), hero: "brew-v60", recipe: true,
        whatsapp: `${hi(v)} For a V60, try 15 g coffee to 250 g water. Wet the grounds, wait 30 seconds and pour the rest slowly. More tips are in the brew guides.`,
      };
    },
  },
  {
    id: "dispatch", label: "Order dispatched", group: service, channels: ["email", "sms", "rcs", "push"], marketing: false,
    description: "A service update after verified carrier handover, without a promotion.",
    copy(v) {
      const reference = v.orderReference ? ` ${v.orderReference}` : "";
      const dispatched = v.dispatchCarrier
        ? `${v.dispatchCarrier} has collected your order${reference} from the roastery.`
        : `Your coffee order${reference} has been dispatched.`;
      const details = v.links.order ?? v.links.account;
      const line = v.dispatchConfirmed
        ? dispatched
        : `You can check the latest information for your coffee order${reference}.`;
      return {
        subject: v.dispatchConfirmed ? `Your coffee order${reference} has been dispatched` : `An update on your coffee order${reference}`,
        preheader: "See the latest delivery information for your order.",
        headline: v.dispatchConfirmed ? "Your coffee is on its way." : "Your coffee order.",
        paragraphs: [
          hi(v), line,
          "If you need a hand with delivery, reply with your order number and we’ll take a look.",
        ],
        action: details ? action("View delivery status", details) : action("Contact Strangers", v.links.contact),
        sms: line, rcs: details ? `${line} Open your order for the latest delivery information.` : line,
        push: {
          title: v.dispatchConfirmed ? "Your order is on its way" : "Your coffee order",
          body: `See the latest delivery information${reference ? ` for order${reference}` : ""}.`,
        },
      };
    },
  },
  {
    id: "wholesale-reorder", label: "Missed wholesale reorder", group: wholesale, channels: ["email"], marketing: true,
    description: "An individual wholesale check-in for a business contact with marketing permission.",
    copy(v) {
      const business = v.businessName ? ` for ${v.businessName}` : "";
      const place = v.locationName ? ` at ${v.locationName}` : "";
      return {
        subject: `Coffee for your next order${business}`,
        preheader: "Checking what you need for the next delivery.",
        headline: "Due a coffee top-up?",
        paragraphs: [
          hi(v),
          `I’m checking in to see what you need for your next wholesale order${business}${place}.`,
          v.productName && v.productVariant
            ? `If you’d like ${v.productName} (${v.productVariant}) again, reply and let us know the quantity and delivery date that work for you.`
            : "Reply with the coffees, quantities and delivery date you have in mind and we’ll help put the order together.",
          "Thanks,\nStrangers Wholesale",
        ],
      };
    },
  },
  {
    id: "invoice", label: "Wholesale invoice check-in", group: wholesale, channels: ["email"], marketing: false,
    description: "An accounts check-in using a balance, due date and reference only after they are verified.",
    copy(v) {
      const payment = v.invoiceReference && v.invoiceBalance
        ? `Our records show a balance of ${v.invoiceBalance} on invoice ${v.invoiceReference}${v.invoiceDueDate ? `, due on ${v.invoiceDueDate}` : ""}.`
        : "We’re checking in about your wholesale account. Reply if you’d like help checking an invoice or need a copy.";
      return {
        subject: v.invoiceReference ? `Checking in on invoice ${v.invoiceReference}` : "Checking in on your wholesale account",
        preheader: "A message from the Strangers accounts team.",
        headline: "Checking in on your invoice.",
        paragraphs: [
          hi(v), payment,
          ...(v.invoiceReference && v.invoiceBalance ? [
            "If the payment is already on its way, please reply with the remittance so we can match it. Let us know if you need a copy of the invoice.",
          ] : []),
          "Thanks,\nStrangers Accounts",
        ],
        action: v.links.invoice ? action("View invoice", v.links.invoice) : action("Open your wholesale account", v.links.wholesaleAccount),
      };
    },
  },
  {
    id: "care-follow-up", label: "Customer care follow-up", group: service, channels: ["email"], marketing: false,
    description: "An individual customer-care reply, with a carrier enquiry mentioned only when recorded.",
    copy(v) {
      return {
        subject: "Following up on your coffee delivery",
        preheader: "A reply from the Strangers customer care team.",
        headline: "An update on your delivery.",
        paragraphs: [
          hi(v),
          v.carrierQueryRecorded
            ? "Thanks for letting us know about the delivery. We’ve asked the carrier for an update and will let you know when we hear back."
            : "Thanks for getting in touch about your delivery. Reply here if there’s anything else you’d like us to know about your order.",
          ...(v.carrierQueryRecorded ? ["If the parcel arrives in the meantime, you can reply here so we can update your case."] : []),
          "Thanks,\nThe Strangers team",
        ],
      };
    },
  },
];
