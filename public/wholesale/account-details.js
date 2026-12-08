export const PRIMARY_LOCATION_FIELDS = ["contact", "phone", "address", "postcode", "deliveryNotes"];
export const ACCOUNT_FIELDS = ["email", "accountsEmail", ...PRIMARY_LOCATION_FIELDS];
export const LOCATION_FIELDS = ["name", ...PRIMARY_LOCATION_FIELDS];
export const locationKey = location => location.id || location.draftKey;

const locationGroups = [
  ["location name", ["name"]], ["contact name", ["contact"]], ["phone", ["phone"]],
  ["delivery address", ["address", "postcode"]], ["delivery notes", ["deliveryNotes"]],
];
const groupValues = (row, fields) => fields.map(field => row[field] || "");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const knownLocations = locations => new Map(locations.filter(location => location.id).map(location => [location.id, location]));
const locationDescription = location => groupValues(location, LOCATION_FIELDS).filter(Boolean).join("\n");
const describeValues = values => values.filter(Boolean).join("\n") || "Blank";
// Compare addresses in the format stored by editedCustomerLocations, including when a save reply was lost.
const tidyAddress = address => address.split(/\r\n?|\n/)
  .map(line => line.trim().replace(/^(?:,\s*)+|(?:\s*,)+$/g, "").replace(/,(?:\s*,)+\s*/g, ", ").trim())
  .filter(Boolean).join("\n");

export function accountDetails(fields, locations, defaultLocationId) {
  return {
    email: (fields.email || "").trim(), accountsEmail: (fields.accountsEmail || "").trim(),
    locations: locations.map(location => ({
      ...(location.id ? { id: location.id } : { draftKey: location.draftKey }),
      ...Object.fromEntries(LOCATION_FIELDS.map(key => [key, key === "address" ? tidyAddress(location[key] || "") : (location[key] || "").trim()])),
    })),
    defaultLocationId,
  };
}

export function mergeAccountDetails(base, draft, saved, choices, uncertainAdditions = [], uncertainFields = new Set()) {
  const conflicts = [];
  const submittedFields = [];
  function review(key, label, mine, theirs, draftText, savedText) {
    const signature = JSON.stringify([mine, theirs, draftText, savedText]);
    const selected = choices.get(key);
    const choice = selected?.signature === signature ? selected.value : null;
    conflicts.push({ key, label, signature, choice, draft: draftText, saved: savedText });
    return choice === "draft" ? mine : theirs;
  }
  function merge(before, mine, theirs, key, label, describe = describeValues) {
    // An edit back to the opening value can be intentional after a reply went missing.
    if (same(mine, theirs) || (same(mine, before) && !uncertainFields.has(key))) return theirs;
    const value = same(theirs, before) ? mine : review(key, label, mine, theirs, describe(mine), describe(theirs));
    if (!same(value, theirs)) submittedFields.push(key);
    return value;
  }

  const openingLocations = knownLocations(base.locations), draftLocations = knownLocations(draft.locations);
  const savedLocations = knownLocations(saved.locations);
  const locations = [];
  for (const latest of saved.locations) {
    const before = openingLocations.get(latest.id), mine = draftLocations.get(latest.id);
    if (!before) { locations.push(latest); continue; }
    if (!mine) {
      const becameDefault = saved.defaultLocationId === latest.id && base.defaultLocationId !== latest.id;
      if (!becameDefault && same(latest, before)) continue;
      const keep = review(`location:${latest.id}`, `${before.name} location`, null, latest,
        `Remove ${before.name}${saved.defaultLocationId === latest.id ? " and change the default location" : ""}`,
        `${locationDescription(latest)}${becameDefault ? "\nSaved as the default location" : ""}`);
      if (keep) locations.push(keep);
      continue;
    }
    const row = { ...latest };
    for (const [label, fields] of locationGroups) {
      const description = latest.id === "primary"
        ? (label === "location name" ? "Main location name" : label[0].toUpperCase() + label.slice(1))
        : `${latest.name} ${label}`;
      const values = merge(groupValues(before, fields), groupValues(mine, fields), groupValues(latest, fields),
        `location:${latest.id}:${fields[0]}`, description);
      fields.forEach((field, index) => { row[field] = values[index]; });
    }
    locations.push(row);
  }

  const uncertain = new Map(uncertainAdditions.map(location => [locationKey(location), location]));
  for (const mine of draft.locations) {
    if (mine.id && savedLocations.has(mine.id)) continue;
    const key = locationKey(mine), { id, ...fields } = mine;
    const addition = { ...fields, draftKey: key };
    const before = openingLocations.get(id);
    const choseDefault = id && draft.defaultLocationId === id && base.defaultLocationId !== id;
    if (!uncertain.has(key) && before && same(before, mine) && !choseDefault) continue;
    const keep = uncertain.has(key)
      ? review(`unconfirmed:${key}`, `${mine.name} location`, addition, null,
        `Add as a new location\n${locationDescription(mine)}`, "Keep the saved address book. The earlier save could not be confirmed.")
      : before ? review(`location:${id}`, `${before.name} location`, addition, null,
        `Add as a new location\n${locationDescription(mine)}${choseDefault ? "\nMake it the default after saving." : ""}`, "Location removed")
      : addition;
    if (keep) locations.push(keep);
  }

  const changes = {};
  for (const [key, label] of [["email", "Order email"], ["accountsEmail", "Accounts email"]]) {
    const [value] = merge([base[key]], [draft[key]], [saved[key]], key, label);
    if (value !== saved[key]) changes[key] = value;
  }
  const hasLocation = id => locations.some(location => location.id === id);
  const savedDefault = saved.defaultLocationId, draftDefault = draft.defaultLocationId;
  let defaultLocationId = hasLocation(savedDefault) ? savedDefault : "primary";
  const pendingDefaultRemoval = conflicts.some(conflict => conflict.key === `location:${savedDefault}` && !conflict.choice);
  if (draftDefault && (draftDefault !== base.defaultLocationId || uncertainFields.has("defaultLocationId")) && hasLocation(draftDefault) && !pendingDefaultRemoval) {
    defaultLocationId = hasLocation(savedDefault)
      ? merge(base.defaultLocationId, draftDefault, savedDefault, "defaultLocationId", "Default location",
        id => locations.find(location => location.id === id).name)
      : draftDefault;
  }
  if (defaultLocationId !== savedDefault) changes.defaultLocationId = defaultLocationId;

  // The locations API replaces the address book. Send it only when changing the book itself.
  const [main, ...others] = locations;
  const [savedMain, ...savedOthers] = saved.locations;
  if (main.name !== savedMain.name || !same(others, savedOthers)) {
    changes.locations = locations;
  } else {
    for (const key of PRIMARY_LOCATION_FIELDS) if (main[key] !== savedMain[key]) changes[key] = main[key];
  }
  return { changes, conflicts, submittedFields, additions: locations.filter(location => !location.id), locationCount: locations.length };
}

export function reconcileAccountAdditions(base, draft, saved, attempts) {
  const savedLocations = knownLocations(saved.details.locations);
  const idsByDraft = new Map(saved.locationDrafts?.map(({ id, draftKey }) => [draftKey, id]));
  const confirmed = new Map(), uncertain = new Map();
  for (const attempt of attempts) {
    if (saved.version <= attempt.version) continue;
    for (const submitted of attempt.additions) {
      const id = idsByDraft.get(submitted.receiptKey);
      if (savedLocations.has(id)) confirmed.set(submitted.draftKey, { id, submitted });
      // No receipt can also mean the location was subsequently removed or saved by an older Worker.
      else if (!saved.locationDrafts || saved.version > attempt.version + 1) uncertain.set(submitted.draftKey, submitted);
    }
  }

  let remapped = false;
  for (const [key, { id, submitted }] of confirmed) {
    uncertain.delete(key);
    const mine = draft.locations.find(location => locationKey(location) === key);
    // Use what was submitted, so a later edit to the confirmed row still conflicts with removal.
    base.locations = base.locations.filter(location => location.id !== id && location.id !== key);
    base.locations.push({ id, ...Object.fromEntries(LOCATION_FIELDS.map(field => [field, submitted[field]])) });
    if (!mine) continue;
    delete mine.draftKey;
    if (draft.defaultLocationId === mine.id) draft.defaultLocationId = null;
    mine.id = id;
    remapped = true;
  }
  return { uncertain: [...uncertain.values()], remapped };
}
