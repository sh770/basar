// נקודת API פרטית לניהול מצב המלאי בענן באמצעות Cloudflare D1

// יצירת תשובת JSON אחידה עם מניעת שמירה במטמון
function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate"
    }
  });
}

// בדיקת מבנה הנתונים לפני שמירתם כדי למנוע הכנסת גיבוי פגום למסד
function isValidInventory(data) {
  if (!data || typeof data !== "object") return false;
  if (!Array.isArray(data.products) || !Array.isArray(data.movements)) return false;
  if (data.products.length > 10000 || data.movements.length > 100000) return false;

  const validProduct = data.products.every(product =>
    product &&
    typeof product.id === "string" &&
    typeof product.name === "string" &&
    Number.isSafeInteger(product.stock) && product.stock >= 0 &&
    Number.isSafeInteger(product.minQty) && product.minQty >= 0 &&
    Number.isSafeInteger(product.incoming) && product.incoming >= 0 &&
    Number.isSafeInteger(product.sold) && product.sold >= 0 &&
    typeof product.unit === "string"
  );

  const validMovement = data.movements.every(movement =>
    movement &&
    typeof movement.id === "string" &&
    typeof movement.productId === "string" &&
    typeof movement.name === "string" &&
    (movement.type === "sale" || movement.type === "receive") &&
    Number.isSafeInteger(movement.qty) && movement.qty > 0 &&
    typeof movement.date === "string" &&
    Number.isSafeInteger(movement.balance) && movement.balance >= 0 &&
    (movement.note === undefined || typeof movement.note === "string")
  );

  return validProduct && validMovement;
}

// וידוא שהבקשה עברה דרך Cloudflare Access לפני גישה למידע הפרטי
function isAuthenticated(request) {
  return Boolean(request.headers.get("Cf-Access-Jwt-Assertion"));
}

// קריאת מצב המלאי השמור בענן
export async function onRequestGet({ request, env }) {
  if (!isAuthenticated(request)) {
    return jsonResponse({ error: "נדרשת התחברות כדי לגשת למלאי." }, 401);
  }

  try {
    const row = await env.DB
      .prepare("SELECT data_json, revision, updated_at FROM inventory_state WHERE id = 1")
      .first();

    if (!row) {
      return jsonResponse({ data: null, revision: 0, updatedAt: null });
    }

    return jsonResponse({
      data: JSON.parse(row.data_json),
      revision: row.revision,
      updatedAt: row.updated_at
    });
  } catch (error) {
    return jsonResponse({ error: "לא ניתן לקרוא את נתוני המלאי כרגע." }, 500);
  }
}

// שמירת מצב מלאי חדש תוך בדיקת גרסה למניעת דריסת עדכון ממכשיר אחר
export async function onRequestPut({ request, env }) {
  if (!isAuthenticated(request)) {
    return jsonResponse({ error: "נדרשת התחברות כדי לעדכן את המלאי." }, 401);
  }

  try {
    const contentLength = Number(request.headers.get("Content-Length") || 0);
    if (contentLength > 1_000_000) {
      return jsonResponse({ error: "קובץ הנתונים גדול מהמותר." }, 413);
    }

    const body = await request.json();
    const expectedRevision = body?.expectedRevision;
    const data = body?.data;

    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !isValidInventory(data)) {
      return jsonResponse({ error: "מבנה נתוני המלאי אינו תקין." }, 400);
    }

    const serialized = JSON.stringify(data);
    if (new TextEncoder().encode(serialized).length > 1_000_000) {
      return jsonResponse({ error: "נתוני המלאי גדולים מהמותר." }, 413);
    }

    if (expectedRevision === 0) {
      const result = await env.DB
        .prepare("INSERT INTO inventory_state (id, data_json, revision, updated_at) VALUES (1, ?, 1, datetime('now')) ON CONFLICT(id) DO NOTHING")
        .bind(serialized)
        .run();

      if (result.meta.changes !== 1) {
        const current = await env.DB
          .prepare("SELECT revision FROM inventory_state WHERE id = 1")
          .first();
        return jsonResponse({
          error: "נתוני הענן כבר עודכנו ממכשיר אחר.",
          revision: current?.revision ?? 0
        }, 409);
      }

      return jsonResponse({ saved: true, revision: 1 });
    }

    const result = await env.DB
      .prepare("UPDATE inventory_state SET data_json = ?, revision = revision + 1, updated_at = datetime('now') WHERE id = 1 AND revision = ?")
      .bind(serialized, expectedRevision)
      .run();

    if (result.meta.changes !== 1) {
      const current = await env.DB
        .prepare("SELECT revision FROM inventory_state WHERE id = 1")
        .first();

      return jsonResponse({
        error: "הנתונים השתנו ממכשיר אחר. יש לטעון מחדש לפני שמירה.",
        revision: current?.revision ?? 0
      }, 409);
    }

    return jsonResponse({ saved: true, revision: expectedRevision + 1 });
  } catch (error) {
    return jsonResponse({ error: "שמירת נתוני המלאי נכשלה." }, 500);
  }
}
