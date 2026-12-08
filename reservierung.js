(() => {
  "use strict";

  const SUPABASE_URL = "https://dlapwemckfhxklytbqkk.supabase.co";
  const SUPABASE_KEY = "sb_publishable_VeeQLARNn-sULZ4snvp3HA_Hd78H5RN";
  const DEVELOPMENT_MODE = false;
  const DEVELOPMENT_PIN_HASH =
    "763f0a51a8e57db6ca611f045f3c5acc85075b79cedebf010f0d2277fb966c3e";
  const params = new URLSearchParams(window.location.search);
  // Profildaten aus dem Gästeportal kommen im URL-Anker (#guest=...), der nie an einen Server oder im Referrer
  // übertragen wird. Alte Links mit Query-Parametern funktionieren weiter. Beides wird sofort aus der Adresse entfernt (A-14).
  const GUEST_PREFILL_KEYS = ["guestLocked", "firstName", "lastName", "email", "phone", "street", "houseNumber", "postalCode", "city", "notes"];
  const guestPrefill = (() => {
    let data = null;
    const hashMatch = window.location.hash.match(/^#guest=([A-Za-z0-9_-]+)$/);
    if (hashMatch) {
      try {
        const binary = atob(hashMatch[1].replace(/-/g, "+").replace(/_/g, "/"));
        const parsed = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (character) => character.charCodeAt(0))));
        if (parsed && typeof parsed === "object") data = parsed;
      } catch (_) { data = null; }
    } else if (params.get("guestLocked") === "1") {
      data = Object.fromEntries(GUEST_PREFILL_KEYS.map((key) => [key, params.get(key) || ""]));
    }
    if (hashMatch || GUEST_PREFILL_KEYS.some((key) => params.has(key))) {
      const cleanURL = new URL(window.location.href);
      GUEST_PREFILL_KEYS.forEach((key) => cleanURL.searchParams.delete(key));
      history.replaceState(history.state, "", `${cleanURL.pathname}${cleanURL.search}`);
    }
    return data;
  })();
  const publicID = params.get("r");
  const cancellationToken = params.get("cancel");
  const reviewCode = params.get("review");
  const receiptToken = params.get("receipt");
  const tableID = params.get("table");
  const requestedLegalDocument = window.location.hash.slice(1);
  const hasPublicRoute = Boolean(publicID || cancellationToken || reviewCode || receiptToken || tableID);
  document.title = tableID
    ? "Speisekarte - haviko."
    : receiptToken
    ? "Digitale Rechnung - haviko."
    : reviewCode
      ? "Bewertung - haviko."
      : cancellationToken
        ? "Reservierung verwalten - haviko."
        : publicID
          ? "Tisch reservieren - haviko."
          : "haviko. | Restaurantsoftware";
  let siteStarted = false;
  let previewUnlocked = false;

  const prefillGuests = Number(new URLSearchParams(location.search).get("guests"));
  const prefillArea = new URLSearchParams(location.search).get("area") || "";
  const state = {
    snapshot: null,
    guests: prefillGuests > 0 ? prefillGuests : 2,
    selectedTime: null,
    selectedIsWaitlist: false,
    step: 1,
    confirmationNumber: "",
    cancellationToken: null,
    reviewCode: reviewCode || ""
  };
  const heroQuickContent = { menu: "", info: "" };

  const $ = (id) => document.getElementById(id);
  const form = $("booking-form");
  const settingsPath = ["restaurant", "settings"];

  function nested(object, path, fallback) {
    let value = object;
    for (const key of path) value = value?.[key];
    return value ?? fallback;
  }

  function escapeHTML(value) {
    return String(value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  async function sha256(value) {
    const bytes = new TextEncoder().encode(value);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  }

  function openDevelopmentPreview() {
    previewUnlocked = true;
    $("development-gate").classList.add("hidden");
    $("site-content").removeAttribute("inert");
    $("site-content").removeAttribute("aria-hidden");
    document.body.classList.remove("gate-locked");
    if (!siteStarted) {
      siteStarted = true;
      start();
    }
    if (requestedLegalDocument) openLegal(requestedLegalDocument, false);
  }

  async function submitDevelopmentPIN(event) {
    event.preventDefault();
    const input = $("development-pin");
    const button = $("gate-submit");
    button.disabled = true;
    $("gate-error").classList.add("hidden");

    if (await sha256(input.value.trim()) === DEVELOPMENT_PIN_HASH) {
      openDevelopmentPreview();
      return;
    }

    input.value = "";
    input.setAttribute("aria-invalid", "true");
    $("gate-error").classList.remove("hidden");
    button.disabled = false;
    input.focus();
  }

  function showFatal(message, title = "Reservierung nicht verfügbar") {
    $("loading").classList.add("hidden");
    form.classList.add("hidden");
    $("stepbar").classList.add("hidden");
    $("fatal").classList.remove("hidden");
    $("fatal").querySelector("h2").textContent = title;
    $("fatal-message").textContent = message;
    const description = $("restaurant-description");
    if (description && /werden für dich geladen/.test(description.textContent)) description.textContent = "";
  }

  function dateInputValue(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function parseLocalDate(value) {
    const [year, month, day] = value.split("-").map(Number);
    return new Date(year, month - 1, day, 12, 0, 0);
  }

  function daySettings(date) {
    const weekday = date.getDay() + 1;
    return nested(state.snapshot, [...settingsPath, "dayAvailability"], [])
      .find((day) => Number(day.id) === weekday);
  }

  function tableAcceptsOnlineBookings(table) {
    const status = String(table?.status || "").toLowerCase();
    return table?.isOnlineBookable &&
      !table?.isPlaceholder &&
      status !== "besetzt" &&
      status !== "reinigen";
  }

  function eligibleTables(area) {
    return (state.snapshot?.tables || []).filter((table) =>
      tableAcceptsOnlineBookings(table) &&
      table.area === area &&
      Number(table.capacity) >= state.guests
    );
  }

  function bookingBlockOverlaps(block, slot, durationMinutes, area, tableID = null) {
    if (block?.isActive === false) return false;
    const startsAt = new Date(block?.startsAt);
    const endsAt = new Date(block?.endsAt);
    if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime())) return false;
    const slotEnd = new Date(slot.getTime() + durationMinutes * 60_000);
    if (!(slot < endsAt && slotEnd > startsAt)) return false;
    if (block.scope === "all") return true;
    if (block.scope === "area") return block.area === area;
    if (block.scope === "table") return tableID && block.tableID === tableID;
    return false;
  }

  function overlaps(slot, reservation, durationMinutes) {
    if (!["Zu bestätigen", "Geplant", "Platziert"].includes(reservation.status)) {
      return false;
    }
    if (reservation.area && reservation.area !== $("area").value) return false;
    const time = new Date(reservation.date);
    return Math.abs(time.getTime() - slot.getTime()) < durationMinutes * 60_000;
  }

  function formatTime(date) {
    return new Intl.DateTimeFormat("de-DE", {
      hour: "2-digit",
      minute: "2-digit"
    }).format(date);
  }

  function formatDate(date) {
    return new Intl.DateTimeFormat("de-DE", {
      weekday: "short",
      day: "2-digit",
      month: "2-digit",
      year: "numeric"
    }).format(date);
  }

  function renderSlots() {
    const container = $("slots");
    container.replaceChildren();
    state.selectedTime = null;
    state.selectedIsWaitlist = false;

    const date = parseLocalDate($("date").value);
    const day = daySettings(date);
    const area = $("area").value;
    const tables = eligibleTables(area);
    const settings = nested(state.snapshot, settingsPath, {});
    const interval = Math.max(Number(settings.slotIntervalMinutes || 15), 15);
    const duration = Math.max(Number(settings.standardDurationMinutes || 90), 15);
    const lead = Number(settings.minimumLeadMinutes || 0) * 60_000;
    const earliest = Date.now() + lead;
    const blockedPeriods = Array.isArray(settings.blockedPeriods)
      ? settings.blockedPeriods
      : [];
    const waitlistEnabled = settings.waitlistEnabled !== false;
    const slots = [];

    if (day?.isOpen && tables.length) {
      for (const window of day.windows || []) {
        for (
          let minutes = Number(window.startMinutes);
          minutes <= Number(window.endMinutes);
          minutes += interval
        ) {
          const slot = new Date(
            date.getFullYear(),
            date.getMonth(),
            date.getDate(),
            Math.floor(minutes / 60),
            minutes % 60,
            0
          );
          if (slot.getTime() < earliest) continue;
          const areaBlocked = blockedPeriods.some((block) =>
            block.scope !== "table" &&
            bookingBlockOverlaps(block, slot, duration, area)
          );
          if (areaBlocked) continue;
          const availableTables = tables.filter((table) =>
            !blockedPeriods.some((block) =>
              block.scope === "table" &&
              bookingBlockOverlaps(block, slot, duration, area, table.id)
            )
          );
          if (!availableTables.length) continue;
          const occupied = (state.snapshot.reservations || [])
            .filter((reservation) => overlaps(slot, reservation, duration))
            .length;
          if (occupied < availableTables.length) {
            slots.push({ time: slot, isWaitlist: false });
          } else if (waitlistEnabled) {
            slots.push({ time: slot, isWaitlist: true });
          }
        }
      }
    }

    $("empty-slots").classList.toggle("hidden", slots.length > 0);
    $("waitlist-notice").classList.toggle(
      "hidden",
      !slots.some((slot) => slot.isWaitlist)
    );
    for (const slot of slots) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = slot.isWaitlist ? "slot waitlist" : "slot";
      button.textContent = slot.isWaitlist
        ? `${formatTime(slot.time)} · Warteliste`
        : formatTime(slot.time);
      button.setAttribute(
        "aria-label",
        slot.isWaitlist
          ? `${formatTime(slot.time)} Uhr, nur Warteliste`
          : `${formatTime(slot.time)} Uhr, verfügbar`
      );
      button.setAttribute("aria-pressed", "false");
      button.addEventListener("click", () => {
        for (const current of container.querySelectorAll(".slot")) {
          current.setAttribute("aria-pressed", "false");
        }
        button.setAttribute("aria-pressed", "true");
        state.selectedTime = slot.time;
        state.selectedIsWaitlist = slot.isWaitlist;
        updateSummary();
      });
      container.append(button);
    }
    updateSummary();
  }

  function updateGuests(delta) {
    const maximum = Number(nested(state.snapshot, [...settingsPath, "maximumPartySize"], 10));
    state.guests = Math.min(maximum, Math.max(1, state.guests + delta));
    $("guests").value = String(state.guests);
    $("guests-value").textContent =
      `${state.guests} ${state.guests === 1 ? "Person" : "Personen"}`;
    renderSlots();
  }

  function summaryRow(label, value) {
    const wrapper = document.createElement("div");
    wrapper.className = "summary-row";
    const term = document.createElement("dt");
    const description = document.createElement("dd");
    term.textContent = label;
    description.textContent = value || "–";
    wrapper.append(term, description);
    return wrapper;
  }

  function updateSummary() {
    if (!$("date").value) return;
    const date = parseLocalDate($("date").value);
    $("summary-guests").textContent = String(state.guests);
    $("summary-date").textContent = formatDate(date);
    $("summary-time").textContent = state.selectedTime
      ? `${formatTime(state.selectedTime)}${state.selectedIsWaitlist ? " · Warteliste" : ""}`
      : "–";
    $("summary-area").textContent = $("area").value || "–";
    $("summary-compact").textContent = state.selectedTime
      ? `${formatDate(date)}, ${formatTime(state.selectedTime)} Uhr${state.selectedIsWaitlist ? " · Warteliste" : ""}`
      : "Noch keine Uhrzeit gewählt";
    $("submit").textContent = state.selectedIsWaitlist
      ? "Auf Warteliste setzen"
      : nested(
          state.snapshot,
          [...settingsPath, "automaticConfirmation"],
          true
        )
        ? "Verbindlich reservieren"
        : "Reservierung anfragen";

    const appointment = $("review-appointment");
    appointment.replaceChildren(
      summaryRow("Personen", String(state.guests)),
      summaryRow("Datum", formatDate(date)),
      summaryRow("Uhrzeit", state.selectedTime ? `${formatTime(state.selectedTime)} Uhr` : "–"),
      summaryRow("Bereich", $("area").value)
    );

    const name = [$("first-name").value.trim(), $("last-name").value.trim()]
      .filter(Boolean).join(" ");
    const address = [
      [$("street").value.trim(), $("house-number").value.trim()]
        .filter(Boolean).join(" "),
      [$("postal-code").value.trim(), $("city").value.trim()]
        .filter(Boolean).join(" ")
    ].filter(Boolean).join(", ");
    const contact = $("review-contact-summary");
    contact.replaceChildren(
      summaryRow("Name", name),
      summaryRow("E-Mail", $("email").value.trim()),
      summaryRow("Telefon", $("phone").value.trim()),
      summaryRow("Adresse", address)
    );
  }

  function applyFieldRules() {
    const rules = nested(state.snapshot, [...settingsPath, "fieldVisibility"], {});
    for (const wrapper of document.querySelectorAll("[data-public-field]")) {
      const visibility = rules[wrapper.dataset.publicField] || "Ausgeblendet";
      const controls = [...wrapper.querySelectorAll("input, textarea, select")];
      wrapper.classList.toggle("hidden", visibility === "Ausgeblendet");
      for (const control of controls) {
        control.required = visibility === "Pflichtfeld";
      }

      const label = wrapper.matches("label")
        ? wrapper
        : wrapper.querySelector("legend, label");
      if (label && visibility === "Optional" && !label.dataset.optionalApplied) {
        const textNode = [...label.childNodes].find((node) => node.nodeType === Node.TEXT_NODE);
        if (textNode) textNode.textContent = `${textNode.textContent.trim()} (optional)`;
        else label.append(" (optional)");
        label.dataset.optionalApplied = "true";
      }
    }
    const hasPreferences = [...$("preference-fields").querySelectorAll("[data-public-field]")]
      .some((field) => !field.classList.contains("hidden"));
    $("preference-fields").classList.toggle("hidden", !hasPreferences);
  }

  function visibleRequiredFields(step) {
    return [...document.querySelector(`[data-booking-step="${step}"]`)
      .querySelectorAll("input[required], textarea[required], select[required]")]
      .filter((element) => !element.closest(".hidden"));
  }

  function validateStep(step, showErrors = false) {
    if (step === 1) return Boolean(state.selectedTime && $("date").value && $("area").value);

    if (step === 2) {
      let valid = true;
      for (const element of visibleRequiredFields(2)) {
        const fieldValid = element.type === "checkbox"
          ? element.checked
          : element.value.trim() !== "" && element.checkValidity();
        element.setAttribute("aria-invalid", showErrors && !fieldValid ? "true" : "false");
        valid = valid && fieldValid;
      }
      const email = $("email").value.trim();
      const phone = $("phone").value.trim();
      const emailValid = email === "" || $("email").checkValidity();
      const phoneValid =
        phone === "" ||
        (/^[+0-9 ()/-]+$/.test(phone) && phone.replace(/\D/g, "").length >= 6);
      const contactValid = (email !== "" || phone !== "") && emailValid && phoneValid;
      if (showErrors && !contactValid) {
        $("contact-error").textContent =
          email === "" && phone === ""
            ? "Bitte gib mindestens eine E-Mail-Adresse oder Telefonnummer an."
            : "Bitte prüfe die eingegebene E-Mail-Adresse oder Telefonnummer.";
      }
      $("contact-error").classList.toggle("hidden", !showErrors || contactValid);
      return valid && contactValid;
    }

    if (step === 3) {
      const allergyRequired = $("allergies").value.trim() !== "";
      return $("privacy").checked && (!allergyRequired || $("allergy-consent").checked);
    }
    return true;
  }

  function goToStep(nextStep) {
    if (nextStep > state.step && !validateStep(state.step, true)) return;
    state.step = nextStep;
    for (const section of document.querySelectorAll("[data-booking-step]")) {
      section.classList.toggle("hidden", Number(section.dataset.bookingStep) !== nextStep);
    }
    for (const indicator of document.querySelectorAll("[data-step-indicator]")) {
      if (Number(indicator.dataset.stepIndicator) === nextStep) {
        indicator.setAttribute("aria-current", "step");
      } else {
        indicator.removeAttribute("aria-current");
      }
    }
    if (nextStep === 3) {
      updateSummary();
      const hasAllergies = $("allergies").value.trim() !== "";
      $("allergy-consent-wrap").classList.toggle("hidden", !hasAllergies);
      $("allergy-consent").required = hasAllergies;
    }
    window.scrollTo({ top: $("stepbar").offsetTop, behavior: "smooth" });
  }

  function configureRestaurant(snapshot) {
    const restaurant = snapshot.restaurant;
    const settings = restaurant.settings;
    document.title = `Reservieren bei ${restaurant.name}`;
    $("restaurant-name").textContent = restaurant.name;
    $("restaurant-description").textContent =
      restaurant.description || "Schnell und unkompliziert einen Tisch anfragen.";
    $("booking-controller").textContent =
      `${restaurant.name} ist für die Bearbeitung deiner Reservierungsdaten verantwortlich. ` +
      `Kontakt: ${restaurant.email || restaurant.phone || restaurant.address || "siehe Reservierungsseite"}.`;

    if (restaurant.titleImageData) {
      $("hero").style.backgroundImage =
        `url(data:image/jpeg;base64,${restaurant.titleImageData})`;
      $("hero").classList.add("has-image");
    }
    if (restaurant.logoData) {
      $("logo").src = `data:image/jpeg;base64,${restaurant.logoData}`;
      $("logo").alt = `Logo von ${restaurant.name}`;
      $("logo").classList.remove("hidden");
    }

    const today = new Date();
    const maximumDate = new Date();
    maximumDate.setDate(today.getDate() + Number(settings.maximumAdvanceDays || 90));
    const firstDate = settings.allowsSameDay
      ? today
      : new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
    $("date").min = dateInputValue(firstDate);
    $("date").max = dateInputValue(maximumDate);
    $("date").value = dateInputValue(firstDate);

    const bookableAreas = [...new Set(
      (snapshot.tables || [])
        .filter(tableAcceptsOnlineBookings)
        .map((table) => table.area)
    )];
    const configured = settings.allowedAreas?.length
      ? settings.allowedAreas.filter((area) => bookableAreas.includes(area))
      : bookableAreas;
    $("area").replaceChildren(...configured.map((area) => {
      const option = document.createElement("option");
      option.value = area;
      option.textContent = area;
      return option;
    }));
    if (prefillArea && configured.includes(prefillArea)) {
      $("area").value = prefillArea;
    }
    if (!configured.length) {
      showFatal(
        "Das Restaurant hat noch keinen online buchbaren Bereich eingerichtet.",
        "Noch keine Tische freigegeben"
      );
      return;
    }

    const info = buildRestaurantInfoParts(restaurant, snapshot);
    $("restaurant-info").innerHTML = info.join("");
    $("restaurant-info").classList.toggle("hidden", info.length === 0);

    const menu = snapshot?.menu || [];
    lastMenuData = menu;
    if (menu.length) {
      $("public-menu").innerHTML = `<div><strong>Speisekarte</strong></div>${renderMenuHTML(menu)}`;
      $("public-menu").classList.remove("hidden");
    } else {
      $("public-menu").classList.add("hidden");
    }

    heroQuickContent.menu = menu.length ? renderMenuHTML(menu) : "";
    heroQuickContent.info = info.length ? info.join("") : "";
    $("hero-menu-button").classList.toggle("hidden", !heroQuickContent.menu);
    $("hero-info-button").classList.toggle("hidden", !heroQuickContent.info);

    applyFieldRules();
    renderSlots();
  }

  async function rpc(name, body) {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
      method: "POST",
      headers: {
        "apikey": SUPABASE_KEY,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || "Die Anfrage ist fehlgeschlagen.");
    return data;
  }

  function combinedNotes() {
    const preferences = [];
    if ($("high-chair").checked) preferences.push("Kinderstuhl gewünscht");
    if ($("wheelchair").checked) preferences.push("Rollstuhlplatz gewünscht");
    if ($("pet").checked) preferences.push("Haustier angekündigt");
    return [$("notes").value.trim(), ...preferences].filter(Boolean).join("\n");
  }

  async function submit(event) {
    event.preventDefault();
    if (!validateStep(3, true) || !state.selectedTime || !navigator.onLine) {
      $("form-error").textContent = navigator.onLine
        ? "Bitte bestätige die erforderlichen Datenschutzhinweise."
        : "Du bist offline. Stelle die Verbindung wieder her und versuche es erneut.";
      $("form-error").classList.remove("hidden");
      return;
    }

    $("submit").disabled = true;
    $("submit").textContent = "Wird gesendet …";
    $("form-error").classList.add("hidden");

    try {
      const result = await rpc("create_public_reservation", {
        p_public_id: publicID,
        p_request_id: crypto.randomUUID(),
        p_guests: state.guests,
        p_starts_at: state.selectedTime.toISOString(),
        p_area: $("area").value,
        p_first_name: $("first-name").value.trim(),
        p_last_name: $("last-name").value.trim(),
        p_email: $("email").value.trim(),
        p_phone: $("phone").value.trim(),
        p_street: $("street").value.trim(),
        p_house_number: $("house-number").value.trim(),
        p_postal_code: $("postal-code").value.trim(),
        p_city: $("city").value.trim(),
        p_occasion: $("occasion").value.trim(),
        p_notes: combinedNotes(),
        p_allergies: $("allergies").value.trim(),
        p_accepts_privacy:
          $("privacy").checked &&
          ($("allergies").value.trim() === "" || $("allergy-consent").checked),
        p_source: "website",
        p_join_waitlist: state.selectedIsWaitlist
      });
      state.confirmationNumber = result.confirmationNumber;
      state.cancellationToken = result.cancellationToken || null;
      if (result.emailEventID) {
        dispatchReservationEmail(result.emailEventID);
      }
      form.classList.add("hidden");
      $("stepbar").classList.add("hidden");
      $("confirmation").classList.remove("hidden");
      $("confirmation-title").textContent = result.isWaitlisted
        ? "Auf Warteliste eingetragen"
        : result.isConfirmed
          ? "Reservierung bestätigt"
          : "Anfrage eingegangen";
      $("confirmation-code").textContent = result.confirmationNumber;
      $("confirmation-message").textContent = result.message;
      $("manage-reservation").classList.toggle(
        "hidden",
        !state.cancellationToken
      );
      state.guestEmail = $("email").value.trim();
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (error) {
      if (error.message.includes("Waitlist is full")) {
        $("form-error").textContent =
          "Die Warteliste für diese Uhrzeit ist inzwischen voll. Bitte wähle eine andere Zeit.";
      } else if (error.message.includes("blocked")) {
        $("form-error").textContent =
          "Diese Uhrzeit wurde vom Restaurant gerade gesperrt. Bitte wähle eine andere Zeit.";
      } else if (
        error.message.includes("available") ||
        error.message.includes("full")
      ) {
        $("form-error").textContent =
          "Diese Uhrzeit wurde gerade vergeben. Bitte gehe zurück und aktualisiere die Auswahl.";
      } else {
        $("form-error").textContent = error.message;
      }
      $("form-error").classList.remove("hidden");
      $("submit").disabled = false;
      $("submit").textContent = state.selectedIsWaitlist
        ? "Auf Warteliste setzen"
        : nested(
            state.snapshot,
            [...settingsPath, "automaticConfirmation"],
            true
          )
          ? "Verbindlich reservieren"
          : "Reservierung anfragen";
    }
  }

  async function dispatchReservationEmail(eventID) {
    if (!eventID) return;
    try {
      await fetch(`${SUPABASE_URL}/functions/v1/reservation-email`, {
        method: "POST",
        headers: {
          "apikey": SUPABASE_KEY,
          "Authorization": `Bearer ${SUPABASE_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ eventID })
      });
    } catch {
      // A mail failure must never undo a successfully stored reservation.
    }
  }

  async function loadCancellation() {
    try {
      const reservation = await rpc(
        "get_public_reservation_for_cancellation",
        { p_token: cancellationToken }
      );
      $("loading").classList.add("hidden");
      $("fatal").classList.add("hidden");
      $("cancellation-manager").classList.remove("hidden");
      $("restaurant-name").textContent = reservation.restaurantName;
      $("restaurant-description").textContent = "Reservierung sicher verwalten.";
      $("cancellation-code").textContent = reservation.confirmationNumber;
      $("cancellation-details").replaceChildren(
        summaryRow("Gast", reservation.guestName),
        summaryRow(
          "Termin",
          new Date(reservation.startsAt).toLocaleString("de-DE", {
            dateStyle: "medium",
            timeStyle: "short"
          })
        ),
        summaryRow("Personen", String(reservation.guests)),
        summaryRow("Bereich", reservation.area),
        summaryRow("Status", reservation.statusLabel)
      );
      $("cancel-reservation").disabled = !reservation.canCancel;
      $("cancel-reservation").classList.toggle("hidden", !reservation.canCancel);
      state.reviewCode = reservation.confirmationNumber;
      $("review-visit").classList.toggle(
        "hidden",
        reservation.status !== "completed"
      );
      $("cancellation-message").textContent = reservation.canCancel
        ? "Du kannst diese Reservierung hier verbindlich stornieren."
        : reservation.status === "cancelled"
          ? "Diese Reservierung wurde bereits storniert."
          : "Die Online-Stornierungsfrist ist abgelaufen. Bitte kontaktiere das Restaurant direkt.";
    } catch {
      showFatal(
        "Der Verwaltungslink ist ungültig oder nicht mehr verfügbar.",
        "Reservierung nicht gefunden"
      );
    }
  }

  async function cancelReservation() {
    const button = $("cancel-reservation");
    button.disabled = true;
    button.textContent = "Wird storniert …";
    $("cancellation-error").classList.add("hidden");
    try {
      const result = await rpc("cancel_public_reservation", {
        p_token: cancellationToken
      });
      if (result.emailEventID) {
        dispatchReservationEmail(result.emailEventID);
      }
      $("cancellation-title").textContent = "Reservierung storniert";
      $("cancellation-message").textContent =
        "Die Stornierung wurde gespeichert. Das Restaurant wurde informiert.";
      button.classList.add("hidden");
    } catch (error) {
      $("cancellation-error").textContent = error.message.includes("deadline")
        ? "Die Online-Stornierungsfrist ist abgelaufen. Bitte kontaktiere das Restaurant."
        : error.message;
      $("cancellation-error").classList.remove("hidden");
      button.disabled = false;
      button.textContent = "Reservierung stornieren";
    }
  }

  function buildRestaurantInfoParts(restaurant, snapshot) {
    const info = [];
    if (restaurant.address) {
      info.push(`<div><strong>Adresse</strong><br>${escapeHTML(restaurant.address)}</div>`);
    }
    if (restaurant.openingHoursText) {
      info.push(`<div><strong>Öffnungszeiten</strong><br>${escapeHTML(restaurant.openingHoursText)}</div>`);
    }
    if (restaurant.phone) {
      info.push(
        `<div><strong>Telefon</strong><br>` +
        `<a href="tel:${encodeURIComponent(restaurant.phone)}">${escapeHTML(restaurant.phone)}</a></div>`
      );
    }
    if (restaurant.email) {
      info.push(
        `<div><strong>E-Mail</strong><br>` +
        `<a href="mailto:${encodeURIComponent(restaurant.email)}">${escapeHTML(restaurant.email)}</a></div>`
      );
    }
    const loyalty = snapshot?.loyaltyConfiguration;
    if (loyalty?.enabled) {
      info.push(
        `<div><strong>Kundenbindungsprogramm</strong><br>Bei jedem ${escapeHTML(String(loyalty.visitsRequired))}. Besuch: ${escapeHTML(loyalty.rewardDescription || "eine Belohnung")}</div>`
      );
    }
    return info;
  }

  let menuLanguage = "de";
  let lastMenuData = [];

  function refreshRenderedMenus() {
    if ($("public-menu") && !$("public-menu").classList.contains("hidden")) {
      $("public-menu").innerHTML = `<div><strong>Speisekarte</strong></div>${renderMenuHTML(lastMenuData)}`;
    }
    if ($("table-menu") && !$("table-menu").classList.contains("hidden")) {
      $("table-menu").innerHTML = renderMenuHTML(lastMenuData);
    }
  }

  function renderMenuHTML(menu) {
    const byCategory = new Map();
    menu.forEach((item) => {
      const list = byCategory.get(item.category) || [];
      list.push(item);
      byCategory.set(item.category, list);
    });
    const formatPrice = (value) => new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" }).format(Number(value || 0));
    const hasEnglish = menu.some((item) => item.nameEN);
    const toggle = hasEnglish
      ? `<div class="menu-language-toggle">
          <button type="button" class="secondary" data-menu-lang="de" ${menuLanguage === "de" ? "disabled" : ""}>Deutsch</button>
          <button type="button" class="secondary" data-menu-lang="en" ${menuLanguage === "en" ? "disabled" : ""}>English</button>
        </div>`
      : "";
    return `${toggle}<div class="menu-list">${[...byCategory.entries()].map(([category, items]) => `
      <div class="menu-category">
        <h3 class="menu-category-title">${escapeHTML(category || "Speisen")}</h3>
        <div class="menu-items">
          ${items.map((item) => `
            <div class="menu-item">
              <span class="menu-item-name">${escapeHTML(menuLanguage === "en" && item.nameEN ? item.nameEN : item.name)}</span>
              <span class="menu-item-dots"></span>
              <span class="menu-item-price">${formatPrice(item.price)}</span>
            </div>`).join("")}
        </div>
      </div>`).join("")}</div>`;
  }

  async function loadTableView(publicIDValue, tableIDValue) {
    $("loading").classList.remove("hidden");
    try {
      const snapshot = await rpc("get_public_booking_snapshot", { p_public_id: publicIDValue });
      const table = (snapshot?.tables || []).find((item) => item.id === tableIDValue);
      $("loading").classList.add("hidden");
      $("fatal").classList.add("hidden");
      form.classList.add("hidden");
      $("stepbar").classList.add("hidden");
      $("confirmation").classList.add("hidden");
      $("cancellation-manager").classList.add("hidden");
      $("review-manager").classList.add("hidden");
      $("receipt-viewer").classList.add("hidden");
      $("table-viewer").classList.remove("hidden");
      $("table-restaurant-name").textContent = snapshot?.restaurant?.name || "Restaurant";
      $("table-name").textContent = table ? table.name : "Tisch";
      const restaurantInfo = buildRestaurantInfoParts(snapshot?.restaurant || {}, snapshot);
      $("table-restaurant-info").innerHTML = restaurantInfo.join("");
      $("table-restaurant-info").classList.toggle("hidden", restaurantInfo.length === 0);
      const menu = snapshot?.menu || [];
      lastMenuData = menu;
      $("table-menu").innerHTML = menu.length
        ? renderMenuHTML(menu)
        : `<div>Die Speisekarte ist online noch nicht verfügbar.</div>`;
      $("table-menu").classList.remove("hidden");
    } catch (error) {
      showFatal(
        "Die Speisekarte konnte nicht geladen werden. Prüfe deine Verbindung und versuche es erneut.",
        "Verbindung fehlgeschlagen"
      );
    }
  }

  function formatEUR(amount) {
    return new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" })
      .format(Number(amount || 0));
  }

  async function loadReceipt(token) {
    $("loading").classList.remove("hidden");
    try {
      const receipt = await rpc("get_public_receipt", { p_token: token });
      if (!receipt) {
        showFatal("Diese Rechnung wurde nicht gefunden oder ist abgelaufen.", "Rechnung nicht verfügbar");
        return;
      }
      $("loading").classList.add("hidden");
      $("fatal").classList.add("hidden");
      form.classList.add("hidden");
      $("stepbar").classList.add("hidden");
      $("confirmation").classList.add("hidden");
      $("cancellation-manager").classList.add("hidden");
      $("review-manager").classList.add("hidden");
      $("receipt-viewer").classList.remove("hidden");
      $("receipt-restaurant-name").textContent = receipt.restaurantName || "Digitale Rechnung";
      $("receipt-invoice-number").textContent = receipt.invoiceNumber || "";
      $("receipt-items").innerHTML = (receipt.items || []).map((item) => `
        <div class="summary-row">
          <dt>${escapeHTML(String(item.quantity ?? 1))}× ${escapeHTML(item.name || "")}</dt>
          <dd>${formatEUR((item.unitPrice ?? 0) * (item.quantity ?? 1))}</dd>
        </div>`).join("");
      $("receipt-total").textContent = formatEUR(receipt.grossAmount);
      $("receipt-meta").textContent = [receipt.paymentMethodName, receipt.sourceName]
        .filter(Boolean)
        .join(" · ");
      const tipLink = $("receipt-tip-link");
      if (receipt.tipLinkURL) {
        tipLink.href = receipt.tipLinkURL;
        tipLink.classList.remove("hidden");
      } else {
        tipLink.classList.add("hidden");
      }
    } catch (error) {
      showFatal(
        "Die Rechnung konnte nicht geladen werden. Prüfe deine Verbindung und versuche es erneut.",
        "Verbindung fehlgeschlagen"
      );
    }
  }

  function openReview(code) {
    state.reviewCode = String(code || "").trim().toUpperCase();
    $("loading").classList.add("hidden");
    $("fatal").classList.add("hidden");
    form.classList.add("hidden");
    $("stepbar").classList.add("hidden");
    $("confirmation").classList.add("hidden");
    $("cancellation-manager").classList.add("hidden");
    $("review-manager").classList.remove("hidden");
    $("review-code").textContent = state.reviewCode;
  }

  async function submitReview(event) {
    event.preventDefault();
    const rating = new FormData(event.currentTarget).get("rating");
    const button = $("submit-review");
    $("review-error").classList.add("hidden");
    if (!rating) {
      $("review-error").textContent = "Bitte wähle zuerst eine Bewertung.";
      $("review-error").classList.remove("hidden");
      return;
    }
    button.disabled = true;
    button.textContent = "Wird gesendet …";
    try {
      await rpc("submit_guest_review", {
        p_confirmation_code: state.reviewCode,
        p_rating: Number(rating),
        p_comment: $("review-comment").value.trim(),
        p_contact_requested: $("review-contact").checked
      });
      event.currentTarget.classList.add("hidden");
      $("review-success").classList.remove("hidden");
      $("review-title").textContent = "Vielen Dank";
    } catch (error) {
      $("review-error").textContent = error.message.includes("after the visit")
        ? "Eine Bewertung ist nach dem abgeschlossenen Besuch möglich."
        : error.message.includes("duplicate")
          ? "Für diese Reservierung wurde bereits eine Bewertung abgegeben."
          : "Die Bewertung konnte nicht gespeichert werden. Bitte versuche es erneut.";
      $("review-error").classList.remove("hidden");
      button.disabled = false;
      button.textContent = "Bewertung senden";
    }
  }

  function updateOnlineStatus() {
    $("offline-banner").classList.toggle("hidden", navigator.onLine);
  }

  const EXTERNAL_LEGAL_PAGES = {
    impressum: "https://haviko.de/impressum/",
    datenschutz: "https://haviko.de/datenschutz/",
    nutzungsbedingungen: "https://haviko.de/nutzungsbedingungen/",
    agb: "https://haviko.de/nutzungsbedingungen/",
    support: "https://support.haviko.de/"
  };

  function openLegal(documentName, updateHash = true) {
    if (Object.prototype.hasOwnProperty.call(EXTERNAL_LEGAL_PAGES, documentName)) {
      window.location.assign(EXTERNAL_LEGAL_PAGES[documentName]);
      return;
    }
    if (
      DEVELOPMENT_MODE &&
      !previewUnlocked
    ) {
      return;
    }
    const article = document.querySelector(`[data-legal-document="${documentName}"]`);
    if (!article) return;
    for (const article of document.querySelectorAll("[data-legal-document]")) {
      article.hidden = article.dataset.legalDocument !== documentName;
    }
    $("legal-dialog-title").textContent = article.querySelector("h1").textContent;
    $("legal-dialog").showModal();
    if (updateHash) history.replaceState(null, "", `#${documentName}`);
  }

  function closeLegal() {
    $("legal-dialog").close();
    if (window.location.hash) {
      history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    }
  }

  function hasStoredDashboardSession() {
    try {
      const item = document.cookie
        .split(";")
        .map((value) => value.trim())
        .find((value) => value.startsWith("haviko_web_session="));
      const session = JSON.parse(
        item ? decodeURIComponent(item.slice("haviko_web_session=".length)) : "null"
      );
      return Boolean(session?.access_token || session?.refresh_token);
    } catch {
      return false;
    }
  }

  function showLandingPage() {
    // Ohne Restaurant-Link gibt es hier nichts zu buchen: zur Haviko-Startseite.
    if (location.hostname.endsWith("haviko.de")) {
      location.replace("https://haviko.de/");
      return;
    }
    $("landing-page").classList.remove("hidden");
    $("hero").classList.add("hidden");
    $("stepbar").classList.add("hidden");
    $("booking-main").classList.add("hidden");
  }

  async function start() {
    if (!hasPublicRoute) {
      if (!requestedLegalDocument && hasStoredDashboardSession()) {
        window.location.replace("https://business.haviko.de/");
        return;
      }
      showLandingPage();
      return;
    }
    if (receiptToken && /^[0-9a-f-]{36}$/i.test(receiptToken)) {
      await loadReceipt(receiptToken);
      return;
    }
    if (tableID && publicID && /^[0-9a-f-]{36}$/i.test(tableID) && /^[0-9a-f-]{36}$/i.test(publicID)) {
      await loadTableView(publicID, tableID);
      return;
    }
    if (reviewCode && /^SVR-[A-Z0-9]{6}$/i.test(reviewCode)) {
      openReview(reviewCode);
      return;
    }
    if (cancellationToken && /^[0-9a-f-]{36}$/i.test(cancellationToken)) {
      await loadCancellation();
      return;
    }
    if (!publicID || !/^[0-9a-f-]{36}$/i.test(publicID)) {
      showFatal(
        "Öffne den persönlichen Reservierungslink des Restaurants. Die Startadresse allein enthält noch kein Restaurant.",
        "Kein Restaurant ausgewählt"
      );
      return;
    }
    try {
      state.snapshot = await rpc("get_public_booking_snapshot", {
        p_public_id: publicID
      });
      if (!state.snapshot?.restaurant?.settings?.bookingEnabled) {
        if (state.snapshot?.restaurant?.name) $("restaurant-name").textContent = state.snapshot.restaurant.name;
        showFatal(
          "Dieses Restaurant nimmt momentan keine Online-Reservierungen an.",
          "Online-Reservierung pausiert"
        );
        return;
      }
      $("loading").classList.add("hidden");
      $("fatal").classList.add("hidden");
      $("stepbar").classList.remove("hidden");
      form.classList.remove("hidden");
      const accentColorHex = state.snapshot?.restaurant?.settings?.accentColorHex;
      if (accentColorHex && /^#?[0-9a-fA-F]{6}$/.test(accentColorHex)) {
        const hex = accentColorHex.startsWith("#") ? accentColorHex : `#${accentColorHex}`;
        document.documentElement.style.setProperty("--restaurant-accent", hex);
      }
      configureRestaurant(state.snapshot);
      try {
        const orderLink = document.getElementById("hero-order");
        const orderURL = new URL("https://gastportal.haviko.de/");
        orderURL.searchParams.set("order", publicID);
        orderURL.searchParams.set("name", state.snapshot?.restaurant?.name || "");
        orderLink.href = orderURL.toString();
        const pickupMenu = await fetch(`${SUPABASE_URL}/rest/v1/rpc/direct_pickup_menu`, { method: "POST", headers: { apikey: SUPABASE_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ p_public_id: publicID }) }).then(r => r.ok ? r.json() : null).catch(() => null);
        if (pickupMenu && Array.isArray(pickupMenu.menu) && pickupMenu.menu.length) orderLink.classList.remove("hidden");
      } catch {}
    } catch (error) {
      const unpublished =
        error.message.includes("Booking link not found") ||
        error.message.includes("not found");
      showFatal(
        unpublished
          ? "Dieser Reservierungslink ist nicht aktiv. Prüfe den Link oder wende dich direkt an das Restaurant."
          : "Das Restaurant konnte nicht geladen werden. Prüfe deine Verbindung und versuche es erneut.",
        unpublished ? "Reservierungslink nicht verfügbar" : "Verbindung fehlgeschlagen"
      );
    }
  }

  $("guests-minus").addEventListener("click", () => updateGuests(-1));
  $("guests-plus").addEventListener("click", () => updateGuests(1));
  $("date").addEventListener("change", renderSlots);
  $("area").addEventListener("change", renderSlots);
  form.addEventListener("input", updateSummary);
  form.addEventListener("submit", submit);
  $("summary-toggle").addEventListener("click", () =>
    $("summary-panel").classList.toggle("expanded")
  );
  $("new-booking").addEventListener("click", () => window.location.reload());

  $("guest-portal-signin").addEventListener("click", async () => {
    const email = state.guestEmail || "";
    const button = $("guest-portal-signin");
    const messageEl = $("guest-portal-message");
    messageEl.classList.remove("visible", "success");
    if (!/^\S+@\S+\.\S+$/.test(email)) {
      messageEl.textContent = "Bitte gib bei der Reservierung eine gültige E-Mail-Adresse an.";
      messageEl.classList.add("visible");
      return;
    }
    button.disabled = true;
    button.textContent = "Wird gesendet …";
    try {
      const response = await fetch(`${SUPABASE_URL}/auth/v1/otp`, {
        method: "POST",
        headers: { apikey: SUPABASE_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ email, create_user: true, options: { emailRedirectTo: "https://gastportal.haviko.de/" } })
      });
      if (!response.ok) throw new Error("Der Anmeldelink konnte gerade nicht gesendet werden.");
      messageEl.textContent = `Ein sicherer Anmeldelink wurde an ${email} gesendet.`;
      messageEl.classList.add("visible", "success");
      button.textContent = "Link erneut senden";
    } catch (error) {
      messageEl.textContent = error.message || "Der Anmeldelink konnte nicht gesendet werden.";
      messageEl.classList.add("visible");
      button.textContent = "Im Gastportal anmelden";
    } finally {
      button.disabled = false;
    }
  });
  $("copy-confirmation").addEventListener("click", async () => {
    await navigator.clipboard.writeText(state.confirmationNumber);
    $("copy-confirmation").textContent = "Kopiert";
  });
  $("manage-reservation").addEventListener("click", () => {
    if (!state.cancellationToken) return;
    window.location.href =
      `${window.location.pathname}?cancel=${encodeURIComponent(state.cancellationToken)}`;
  });
  $("cancel-reservation").addEventListener("click", cancelReservation);
  document.addEventListener("click", (event) => {
    const button = event.target.closest("[data-menu-lang]");
    if (!button) return;
    menuLanguage = button.dataset.menuLang;
    refreshRenderedMenus();
  });
  $("review-visit").addEventListener("click", () => openReview(state.reviewCode));
  $("receipt-back").addEventListener("click", () => {
    window.location.href = window.location.pathname;
  });
  $("table-back").addEventListener("click", () => {
    window.location.href = `${window.location.pathname}?r=${encodeURIComponent(publicID || "")}`;
  });
  function openHeroQuickPanel(title, html) {
    $("hero-quick-panel-title").textContent = title;
    $("hero-quick-panel-body").innerHTML = html;
    $("hero-quick-panel").classList.remove("hidden");
  }
  $("hero-menu-button").addEventListener("click", () => {
    if (heroQuickContent.menu) openHeroQuickPanel("Speisekarte", heroQuickContent.menu);
  });
  $("hero-info-button").addEventListener("click", () => {
    if (heroQuickContent.info) openHeroQuickPanel("Über das Restaurant", heroQuickContent.info);
  });
  $("hero-quick-close").addEventListener("click", () => {
    $("hero-quick-panel").classList.add("hidden");
  });
  $("hero-quick-panel").addEventListener("click", (event) => {
    if (event.target.id === "hero-quick-panel") $("hero-quick-panel").classList.add("hidden");
  });
  $("review-form").addEventListener("submit", submitReview);
  $("review-back").addEventListener("click", () => {
    if (cancellationToken) {
      $("review-manager").classList.add("hidden");
      $("cancellation-manager").classList.remove("hidden");
    } else {
      window.location.href = window.location.pathname;
    }
  });
  $("back-to-booking").addEventListener("click", () => {
    window.location.href = publicID
      ? `${window.location.pathname}?r=${encodeURIComponent(publicID)}`
      : window.location.pathname;
  });
  $("gate-form").addEventListener("submit", submitDevelopmentPIN);
  $("close-legal").addEventListener("click", closeLegal);
  $("legal-dialog").addEventListener("click", (event) => {
    if (event.target === $("legal-dialog")) closeLegal();
  });
  window.addEventListener("online", updateOnlineStatus);
  window.addEventListener("offline", updateOnlineStatus);

  for (const button of document.querySelectorAll("[data-next-step]")) {
    button.addEventListener("click", () => goToStep(Number(button.dataset.nextStep)));
  }
  for (const button of document.querySelectorAll("[data-previous-step]")) {
    button.addEventListener("click", () => goToStep(Number(button.dataset.previousStep)));
  }
  for (const button of document.querySelectorAll("[data-legal]")) {
    button.addEventListener("click", () => openLegal(button.dataset.legal));
  }

  updateOnlineStatus();

  const hasSharedPreviewAccess = document.cookie
    .split(";")
    .map((value) => value.trim())
    .some((value) => value === "haviko_preview_access=granted");

  if (guestPrefill) {
    const prefillValue = (key) => String(guestPrefill[key] ?? "").slice(0, 200);
    const lockedFields = {
      "first-name": prefillValue("firstName"),
      "last-name": prefillValue("lastName"),
      "email": prefillValue("email"),
      "phone": prefillValue("phone"),
      "street": prefillValue("street"),
      "house-number": prefillValue("houseNumber"),
      "postal-code": prefillValue("postalCode"),
      "city": prefillValue("city")
    };
    for (const [id, value] of Object.entries(lockedFields)) {
      const input = $(id);
      if (!input) continue;
      input.value = value;
      input.disabled = true;
    }
    const contactFields = $("contact-fields");
    if (contactFields) {
      const hint = document.createElement("p");
      hint.className = "field-hint full";
      hint.textContent = "Diese Angaben stammen aus deinem Gästeportal-Profil und können hier nicht geändert werden. Passe sie bei Bedarf im Gästeportal unter Einstellungen an.";
      contactFields.appendChild(hint);
    }
  }

  if (!DEVELOPMENT_MODE || hasSharedPreviewAccess) {
    openDevelopmentPreview();
  } else {
    window.location.replace(
      `https://autorisieren.haviko.de/?next=${encodeURIComponent(window.location.href)}`
    );
  }
})();

