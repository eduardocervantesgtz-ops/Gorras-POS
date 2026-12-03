/* ==========================================================================
   GORRAS POS v1.0 — Núcleo puro de cálculo + IndexedDB + UI
   Todo dinero en centavos MXN (enteros). Fechas en ISO AAAA-MM-DD.
   ========================================================================== */

let DB_NAME = "gorras_pos_db";
const DB_VERSION = 1;
let _dbPromise = null;

function setDatabaseName(name) {
  if (name && name !== DB_NAME) {
    DB_NAME = name;
    _dbPromise = null;
  }
}

function uid(prefix = "id") {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function todayISO() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function nowISOString() {
  return new Date().toISOString();
}

function pesosToCents(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100);
}

function formatMXN(cents) {
  const safe = Number.isFinite(cents) ? cents : 0;
  const sign = safe < 0 ? "-" : "";
  const abs = Math.abs(Math.round(safe));
  const pesos = Math.floor(abs / 100);
  const rem = String(abs % 100).padStart(2, "0");
  const withCommas = pesos.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign}$${withCommas}.${rem}`;
}

function hashPin(pin) {
  const str = String(pin || "").trim();
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

/* ==========================================================================
   FUNCIONES PURAS DE CÁLCULO (SECCIÓN 5)
   ========================================================================== */

function calcularCostoUnitarioReal(cantidad, precioUnitarioCents, gastosExtraCents = 0) {
  const qty = Number(cantidad);
  if (!Number.isInteger(qty) || qty <= 0) {
    throw new Error("La cantidad debe ser un entero mayor a 0.");
  }
  const totalCents = Math.round(qty * Number(precioUnitarioCents) + Number(gastosExtraCents || 0));
  return Math.floor(totalCents / qty);
}

function calcularExistenciasPorProducto(purchases, sales) {
  const stockMap = {};

  for (const p of purchases || []) {
    if (p.estado === "ANULADA") continue;
    stockMap[p.productoId] = (stockMap[p.productoId] || 0) + Number(p.cantidad);
  }

  for (const s of sales || []) {
    if (s.estado === "ANULADA") continue;
    for (const item of s.items || []) {
      stockMap[item.productoId] = (stockMap[item.productoId] || 0) - Number(item.cantidad);
    }
  }

  return stockMap;
}

function consumirFIFOProducto(purchases, sales, productId, qtyToSell) {
  const qty = Number(qtyToSell);
  if (!Number.isInteger(qty) || qty <= 0) {
    throw new Error("Cantidad a vender inválida.");
  }

  const batches = (purchases || [])
    .filter((p) => p.productoId === productId && p.estado !== "ANULADA")
    .slice()
    .sort((a, b) => {
      if (a.fecha !== b.fecha) return a.fecha < b.fecha ? -1 : 1;
      return String(a.createdAt || a.id).localeCompare(String(b.createdAt || b.id));
    });

  const working = batches.map((b) => {
    const unitCost = Number.isInteger(b.costoUnitarioCents)
      ? b.costoUnitarioCents
      : calcularCostoUnitarioReal(b.cantidad, b.precioUnitarioCents, b.gastosExtraCents);
    const totalBatchCents = Number.isInteger(b.totalLoteCents)
      ? b.totalLoteCents
      : Math.round(Number(b.cantidad) * Number(b.precioUnitarioCents) + Number(b.gastosExtraCents || 0));
    return {
      loteId: b.id,
      fecha: b.fecha,
      origQty: Number(b.cantidad),
      availQty: Number(b.cantidad),
      availCents: totalBatchCents,
      unitCost
    };
  });

  const activeSales = (sales || [])
    .filter((s) => s.estado === "ACTIVA")
    .slice()
    .sort((a, b) => {
      if (a.fecha !== b.fecha) return a.fecha < b.fecha ? -1 : 1;
      return String(a.createdAt || a.id).localeCompare(String(b.createdAt || b.id));
    });

  for (const sale of activeSales) {
    for (const it of sale.items || []) {
      if (it.productoId !== productId) continue;
      let needed = Number(it.cantidad);
      for (const w of working) {
        if (needed <= 0 || w.availQty <= 0) continue;
        const take = Math.min(w.availQty, needed);
        if (take === w.availQty) {
          w.availCents = 0;
        } else {
          const perPiece = Math.floor(w.availCents / w.availQty);
          w.availCents -= perPiece * take;
        }
        w.availQty -= take;
        needed -= take;
      }
    }
  }

  const totalAvailable = working.reduce((acc, w) => acc + w.availQty, 0);
  if (qty > totalAvailable) {
    throw new Error(`Stock insuficiente: disponible ${totalAvailable}, solicitado ${qty}.`);
  }

  let remainingToConsume = qty;
  let costoAplicadoCents = 0;
  const breakdown = [];

  for (const w of working) {
    if (remainingToConsume <= 0) break;
    if (w.availQty <= 0) continue;

    const take = Math.min(w.availQty, remainingToConsume);
    let takenCents = 0;

    if (take === w.availQty) {
      takenCents = w.availCents;
    } else {
      const perPiece = Math.floor(w.availCents / w.availQty);
      takenCents = perPiece * take;
    }

    w.availQty -= take;
    w.availCents -= takenCents;
    remainingToConsume -= take;
    costoAplicadoCents += takenCents;

    breakdown.push({
      loteId: w.loteId,
      cantidad: take,
      costoCents: takenCents,
      restanteLote: w.availQty
    });
  }

  return {
    costoAplicadoCents,
    breakdown
  };
}

function calcularDetalleVenta(items, costoAplicadoCents, sellerPct = 50) {
  const ingresoTotalCents = (items || []).reduce(
    (sum, it) => sum + Math.round(Number(it.cantidad) * Number(it.precioUnitarioVentaCents)),
    0
  );
  const recompraCents = Math.round(costoAplicadoCents);
  const utilidadCents = ingresoTotalCents - recompraCents;
  const pctSeller = Number(sellerPct);
  const vendedorCents = Math.round((utilidadCents * pctSeller) / 100);
  const inversionistaUtilidadCents = utilidadCents - vendedorCents;
  const entregarInversionistaCents = recompraCents + inversionistaUtilidadCents;

  return {
    ingresoTotalCents,
    costoAplicadoCents: recompraCents,
    recompraCents,
    utilidadCents,
    vendedorCents,
    inversionistaUtilidadCents,
    entregarInversionistaCents,
    sellerPct: pctSeller,
    investorPct: 100 - pctSeller
  };
}

function calcularTotalInvertido(purchases) {
  return (purchases || [])
    .filter((p) => p.estado !== "ANULADA" && p.origenDinero === "INVERSION_NUEVA")
    .reduce((sum, p) => sum + Math.round(p.totalLoteCents), 0);
}

function calcularFondoRecompra(sales, purchases) {
  const recomprasVentas = (sales || [])
    .filter((s) => s.estado === "ACTIVA")
    .reduce((sum, s) => sum + Math.round(s.recompraCents || s.costoAplicadoCents || 0), 0);

  const usadoFondo = (purchases || [])
    .filter((p) => p.estado !== "ANULADA" && p.origenDinero === "FONDO_RECOMPRA")
    .reduce((sum, p) => sum + Math.round(p.totalLoteCents), 0);

  return recomprasVentas - usadoFondo;
}

function calcularInventarioValorizado(products, purchases, sales) {
  let totalCents = 0;
  const perProduct = {};

  for (const prod of products || []) {
    const batches = (purchases || [])
      .filter((p) => p.productoId === prod.id && p.estado !== "ANULADA")
      .slice()
      .sort((a, b) => {
        if (a.fecha !== b.fecha) return a.fecha < b.fecha ? -1 : 1;
        return String(a.createdAt || a.id).localeCompare(String(b.createdAt || b.id));
      });

    const working = batches.map((b) => ({
      availQty: Number(b.cantidad),
      availCents: Number(b.totalLoteCents)
    }));

    const activeSales = (sales || [])
      .filter((s) => s.estado === "ACTIVA")
      .slice()
      .sort((a, b) => {
        if (a.fecha !== b.fecha) return a.fecha < b.fecha ? -1 : 1;
        return String(a.createdAt || a.id).localeCompare(String(b.createdAt || b.id));
      });

    for (const sale of activeSales) {
      for (const it of sale.items || []) {
        if (it.productoId !== prod.id) continue;
        let needed = Number(it.cantidad);
        for (const w of working) {
          if (needed <= 0 || w.availQty <= 0) continue;
          const take = Math.min(w.availQty, needed);
          if (take === w.availQty) {
            w.availCents = 0;
          } else {
            w.availCents -= Math.floor(w.availCents / w.availQty) * take;
          }
          w.availQty -= take;
          needed -= take;
        }
      }
    }

    const prodCents = working.reduce((s, w) => s + w.availCents, 0);
    const prodQty = working.reduce((s, w) => s + w.availQty, 0);
    perProduct[prod.id] = { qty: prodQty, valueCents: prodCents };
    totalCents += prodCents;
  }

  return { totalCents, perProduct };
}

function filtrarPorFecha(records, startISO, endISO) {
  return (records || []).filter((r) => {
    if (!r.fecha) return false;
    if (startISO && r.fecha < startISO) return false;
    if (endISO && r.fecha > endISO) return false;
    return true;
  });
}

function getPeriodRange(period, customStart, customEnd, refDateISO = todayISO()) {
  if (period === "TODO") return { start: null, end: null };
  if (period === "HOY") return { start: refDateISO, end: refDateISO };
  if (period === "RANGO") return { start: customStart || null, end: customEnd || null };

  const [y, m, d] = refDateISO.split("-").map(Number);
  const dt = new Date(y, m - 1, d);

  if (period === "SEMANA") {
    const day = dt.getDay();
    const diffToMon = day === 0 ? 6 : day - 1;
    const mon = new Date(y, m - 1, d - diffToMon);
    const sun = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + 6);
    const fmt = (x) =>
      `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
    return { start: fmt(mon), end: fmt(sun) };
  }

  if (period === "MES") {
    const start = `${y}-${String(m).padStart(2, "0")}-01`;
    const lastDay = new Date(y, m, 0).getDate();
    const end = `${y}-${String(m).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;
    return { start, end };
  }

  return { start: null, end: null };
}

/* ==========================================================================
   CAPA INDEXEDDB (con conexión única y cierre limpio en versionchange)
   ========================================================================== */

function openDB() {
  if (_dbPromise) return _dbPromise;
  _dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      const stores = ["users", "products", "purchases", "sales", "settings", "settlements"];
      for (const name of stores) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name, { keyPath: "id" });
        }
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        _dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      _dbPromise = null;
      reject(req.error);
    };
    req.onblocked = () => {
      _dbPromise = null;
      reject(new Error("IndexedDB bloqueada por otra pestaña abierta."));
    };
  });
  return _dbPromise;
}

async function dbGetAll(storeName) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const store = tx.objectStore(storeName);
    const req = store.getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function dbPut(storeName, value) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    const req = store.put(value);
    tx.oncomplete = () => resolve(value);
    req.onerror = () => reject(req.error);
    tx.onerror = () => reject(tx.error);
  });
}

async function dbClearAll() {
  const db = await openDB();
  const stores = ["users", "products", "purchases", "sales", "settings", "settlements"];
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, "readwrite");
    for (const name of stores) {
      tx.objectStore(name).clear();
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function dbDeleteCurrentDatabase() {
  if (_dbPromise) {
    try {
      const db = await _dbPromise;
      db.close();
    } catch (_) {}
    _dbPromise = null;
  }
  return new Promise((resolve) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
}

/* ==========================================================================
   COMPRESIÓN DE IMAGEN A <= 200 KB
   ========================================================================== */

function compressImageTo200KB(file) {
  return new Promise((resolve, reject) => {
    if (!file) return resolve("");
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement("canvas");
        let w = img.width;
        let h = img.height;
        const maxDim = 800;
        if (w > maxDim || h > maxDim) {
          if (w > h) {
            h = Math.round((h * maxDim) / w);
            w = maxDim;
          } else {
            w = Math.round((w * maxDim) / h);
            h = maxDim;
          }
        }
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, w, h);

        let quality = 0.85;
        let dataUrl = canvas.toDataURL("image/jpeg", quality);
        const approxBytes = (str) => Math.ceil((str.length * 3) / 4);

        while (approxBytes(dataUrl) > 200 * 1024 && quality > 0.25) {
          quality -= 0.1;
          dataUrl = canvas.toDataURL("image/jpeg", quality);
        }

        while (approxBytes(dataUrl) > 200 * 1024 && canvas.width > 240) {
          canvas.width = Math.round(canvas.width * 0.8);
          canvas.height = Math.round(canvas.height * 0.8);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          dataUrl = canvas.toDataURL("image/jpeg", 0.6);
        }

        if (approxBytes(dataUrl) > 200 * 1024) {
          reject(new Error("No se pudo comprimir la imagen a ≤200 KB."));
          return;
        }
        resolve(dataUrl);
      };
      img.onerror = () => reject(new Error("Archivo de imagen inválido."));
      img.src = reader.result;
    };
    reader.onerror = () => reject(new Error("Error al leer el archivo."));
    reader.readAsDataURL(file);
  });
}

/* ==========================================================================
   ESTADO DE APLICACIÓN E INTERFAZ
   ========================================================================== */

const state = {
  screen: "home",
  historyStack: ["home"],
  currentUser: null,
  selectedLoginUser: null,
  users: [],
  products: [],
  purchases: [],
  sales: [],
  settlements: [],
  settings: { id: "main", sellerPct: 50 },
  cart: [],
  reportPeriod: "HOY",
  settlementPeriod: "HOY",
  pendingPhotoDataUrl: "",
  quickPhotoDataUrl: "",
  voidTarget: null
};

const SCREEN_TITLES = {
  setup: "GORRAS POS — Alta inicial",
  login: "GORRAS POS — Iniciar sesión",
  home: "GORRAS POS",
  sell: "VENDER",
  buy: "COMPRAR",
  inventory: "INVENTARIO",
  reports: "REPORTES",
  settlement: "LIQUIDACIÓN",
  settings: "AJUSTES"
};

async function loadAllData() {
  const [users, products, purchases, sales, settingsList, settlements] = await Promise.all([
    dbGetAll("users"),
    dbGetAll("products"),
    dbGetAll("purchases"),
    dbGetAll("sales"),
    dbGetAll("settings"),
    dbGetAll("settlements")
  ]);

  state.users = users;
  state.products = products;
  state.purchases = purchases;
  state.sales = sales;
  state.settlements = settlements;
  const mainSet = settingsList.find((s) => s.id === "main");
  state.settings = mainSet || { id: "main", sellerPct: 50 };
}

function updateTopbar() {
  const titleEl = document.getElementById("screenTitle");
  if (!titleEl) return;
  titleEl.textContent = SCREEN_TITLES[state.screen] || "GORRAS POS";
  const sessionEl = document.getElementById("sessionInfo");
  const btnLock = document.getElementById("btnLock");
  const btnBack = document.getElementById("btnBack");

  if (state.currentUser) {
    sessionEl.textContent = `${state.currentUser.nombre} (${state.currentUser.rol})`;
    btnLock.style.display = "inline-block";
  } else {
    sessionEl.textContent = "Sin sesión activa";
    btnLock.style.display = "none";
  }

  btnBack.style.display =
    state.screen === "home" || state.screen === "setup" || state.screen === "login"
      ? "none"
      : "inline-block";

  const netEl = document.getElementById("netStatus");
  netEl.textContent = navigator.onLine ? "Online / Offline" : "Modo avión";
}

function showScreen(name, pushHistory = true) {
  state.screen = name;
  if (pushHistory && state.historyStack[state.historyStack.length - 1] !== name) {
    state.historyStack.push(name);
  }

  const allScreens = document.querySelectorAll(".screen");
  allScreens.forEach((el) => (el.style.display = "none"));

  const mapId = {
    setup: "screenSetup",
    login: "screenLogin",
    home: "screenHome",
    sell: "screenSell",
    buy: "screenBuy",
    inventory: "screenInventory",
    reports: "screenReports",
    settlement: "screenSettlement",
    settings: "screenSettings"
  };

  const target = document.getElementById(mapId[name]);
  if (target) target.style.display = "block";

  updateTopbar();

  if (name === "login") renderLogin();
  if (name === "home") renderHome();
  if (name === "sell") renderSell();
  if (name === "buy") renderBuy();
  if (name === "inventory") renderInventory();
  if (name === "reports") renderReports();
  if (name === "settlement") renderSettlement();
  if (name === "settings") renderSettings();
}

function goBack() {
  if (state.screen === "home") return;
  state.historyStack.pop();
  const prev = state.historyStack[state.historyStack.length - 1] || "home";
  showScreen(prev, false);
}

/* ==========================================================================
   SETUP & LOGIN
   ========================================================================== */

async function handleSetupSubmit(e) {
  e.preventDefault();
  const errEl = document.getElementById("setupError");
  errEl.style.display = "none";

  const invName = document.getElementById("invName").value.trim();
  const invPin = document.getElementById("invPin").value.trim();
  const venName = document.getElementById("venName").value.trim();
  const venPin = document.getElementById("venPin").value.trim();

  if (!invName || !venName) {
    errEl.textContent = "Ingresa ambos nombres.";
    errEl.style.display = "block";
    return;
  }
  if (!/^\d{4}$/.test(invPin) || !/^\d{4}$/.test(venPin)) {
    errEl.textContent = "Cada PIN debe tener exactamente 4 dígitos numéricos.";
    errEl.style.display = "block";
    return;
  }

  const u1 = {
    id: "user_investor",
    nombre: invName,
    rol: "INVERSIONISTA",
    pinHash: hashPin(invPin)
  };
  const u2 = {
    id: "user_seller",
    nombre: venName,
    rol: "VENDEDOR",
    pinHash: hashPin(venPin)
  };

  await dbPut("users", u1);
  await dbPut("users", u2);
  await dbPut("settings", { id: "main", sellerPct: 50 });

  await loadAllData();
  state.currentUser = u1;
  state.historyStack = ["home"];
  showScreen("home", false);
}

function renderLogin() {
  const container = document.getElementById("loginUserButtons");
  container.innerHTML = "";
  document.getElementById("pinPanel").style.display = "none";
  document.getElementById("pinError").style.display = "none";
  state.selectedLoginUser = null;

  for (const u of state.users) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "user-btn";
    btn.innerHTML = `<span>${escapeHtml(u.nombre)}</span><span class="user-btn-role">${u.rol}</span>`;
    btn.addEventListener("click", () => {
      state.selectedLoginUser = u;
      document.getElementById("pinPanel").style.display = "block";
      document.getElementById("pinTargetLabel").textContent = `PIN de ${u.nombre} (${u.rol})`;
      document.getElementById("pinInput").value = "";
      document.getElementById("pinError").style.display = "none";
      document.getElementById("pinInput").focus();
    });
    container.appendChild(btn);
  }
}

function handlePinLogin() {
  const errEl = document.getElementById("pinError");
  const pinVal = document.getElementById("pinInput").value.trim();
  if (!state.selectedLoginUser) return;

  if (hashPin(pinVal) !== state.selectedLoginUser.pinHash) {
    errEl.textContent = "PIN incorrecto.";
    errEl.style.display = "block";
    return;
  }

  state.currentUser = state.selectedLoginUser;
  state.historyStack = ["home"];
  showScreen("home", false);
}

/* ==========================================================================
   INICIO
   ========================================================================== */

function renderHome() {
  const totalInv = calcularTotalInvertido(state.purchases);
  const fondoRecompra = calcularFondoRecompra(state.sales, state.purchases);
  const invVal = calcularInventarioValorizado(state.products, state.purchases, state.sales).totalCents;

  const activeSales = state.sales.filter((s) => s.estado === "ACTIVA");
  const utilidadTotal = activeSales.reduce((acc, s) => acc + Number(s.utilidadCents || 0), 0);

  document.getElementById("homeKpis").innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">Fondo de recompra</div>
      <div class="kpi-value">${formatMXN(fondoRecompra)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Utilidad acumulada</div>
      <div class="kpi-value">${formatMXN(utilidadTotal)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Inventario valorizado</div>
      <div class="kpi-value">${formatMXN(invVal)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Total invertido</div>
      <div class="kpi-value">${formatMXN(totalInv)}</div>
    </div>
  `;
}

/* ==========================================================================
   VENDER (MÁXIMO 3 TOQUES DESDE INICIO: VENDER -> GORRA -> COBRAR)
   ========================================================================== */

function renderSell() {
  document.getElementById("sellDate").value = todayISO();
  document.getElementById("sellError").style.display = "none";
  document.getElementById("confirmLossCheck").checked = false;

  const stockMap = calcularExistenciasPorProducto(state.purchases, state.sales);
  const grid = document.getElementById("sellProductGrid");
  grid.innerHTML = "";

  const activeProds = state.products.filter((p) => p.activo !== false);

  if (activeProds.length === 0) {
    grid.innerHTML = `<p class="muted">No hay productos registrados. Ve a COMPRAR o INVENTARIO para agregar gorras.</p>`;
  }

  for (const prod of activeProds) {
    const stock = stockMap[prod.id] || 0;
    const inCart = state.cart.find((c) => c.productoId === prod.id);
    const card = document.createElement("button");
    card.type = "button";
    card.className = `prod-card ${inCart ? "selected" : ""} ${stock <= 0 ? "out" : ""}`;
    const mediaHtml = prod.fotoDataUrl
      ? `<img class="prod-thumb" src="${prod.fotoDataUrl}" alt="${escapeHtml(prod.nombre)}" />`
      : `<div class="prod-placeholder">🧢</div>`;

    card.innerHTML = `
      ${mediaHtml}
      <div class="prod-name">${escapeHtml(prod.nombre)}</div>
      <div class="prod-meta">${formatMXN(prod.precioSugeridoCents || 0)} · Stock: <strong>${stock}</strong>${inCart ? ` (En carrito: ${inCart.cantidad})` : ""}</div>
    `;

    card.addEventListener("click", () => {
      addOneToCart(prod);
    });
    grid.appendChild(card);
  }

  renderCart();
}

function addOneToCart(prod) {
  const errEl = document.getElementById("sellError");
  errEl.style.display = "none";
  const stockMap = calcularExistenciasPorProducto(state.purchases, state.sales);
  const available = stockMap[prod.id] || 0;

  const existing = state.cart.find((c) => c.productoId === prod.id);
  const currentQty = existing ? existing.cantidad : 0;

  if (currentQty + 1 > available) {
    errEl.textContent = `No hay más existencia de "${prod.nombre}" (disponible: ${available}).`;
    errEl.style.display = "block";
    return;
  }

  if (existing) {
    existing.cantidad += 1;
  } else {
    state.cart.push({
      productoId: prod.id,
      cantidad: 1,
      precioUnitarioVentaCents: Number(prod.precioSugeridoCents || 0)
    });
  }
  renderSell();
}

function renderCart() {
  const cartEl = document.getElementById("cartItems");
  const btnCharge = document.getElementById("btnCharge");
  const previewEl = document.getElementById("sellPreviewBox");
  const warnEl = document.getElementById("sellLossWarning");

  if (state.cart.length === 0) {
    cartEl.innerHTML = `<p class="muted">Toca una gorra arriba para agregarla al carrito.</p>`;
    previewEl.innerHTML = `Total a cobrar: <strong>$0.00</strong>`;
    warnEl.style.display = "none";
    btnCharge.textContent = "COBRAR $0.00";
    return;
  }

  cartEl.innerHTML = "";
  let totalCents = 0;
  let totalCostoAplicado = 0;
  const simSales = state.sales.slice();

  for (let idx = 0; idx < state.cart.length; idx++) {
    const item = state.cart[idx];
    const prod = state.products.find((p) => p.id === item.productoId);
    const lineTotal = item.cantidad * item.precioUnitarioVentaCents;
    totalCents += lineTotal;

    try {
      const fifoRes = consumirFIFOProducto(state.purchases, simSales, item.productoId, item.cantidad);
      totalCostoAplicado += fifoRes.costoAplicadoCents;
      simSales.push({
        id: "sim_" + idx,
        fecha: todayISO(),
        createdAt: new Date(Date.now() + idx).toISOString(),
        estado: "ACTIVA",
        items: [{ productoId: item.productoId, cantidad: item.cantidad }]
      });
    } catch (_) {}

    const row = document.createElement("div");
    row.className = "cart-row";
    row.innerHTML = `
      <div>
        <strong>${escapeHtml(prod ? prod.nombre : item.productoId)}</strong><br/>
        <span class="muted">Subtotal: ${formatMXN(lineTotal)}</span>
      </div>
      <div class="qty-controls">
        <button type="button" class="qty-btn" data-dec="${idx}">-</button>
        <strong>${item.cantidad}</strong>
        <button type="button" class="qty-btn" data-inc="${idx}">+</button>
        <input type="number" step="0.01" min="0" class="cart-price-input" data-price-idx="${idx}" value="${(item.precioUnitarioVentaCents / 100).toFixed(2)}" aria-label="Precio unitario" />
      </div>
    `;
    cartEl.appendChild(row);
  }

  cartEl.querySelectorAll("[data-dec]").forEach((b) => {
    b.addEventListener("click", () => {
      const i = Number(b.getAttribute("data-dec"));
      state.cart[i].cantidad -= 1;
      if (state.cart[i].cantidad <= 0) state.cart.splice(i, 1);
      renderSell();
    });
  });

  cartEl.querySelectorAll("[data-inc]").forEach((b) => {
    b.addEventListener("click", () => {
      const i = Number(b.getAttribute("data-inc"));
      const prod = state.products.find((p) => p.id === state.cart[i].productoId);
      if (prod) addOneToCart(prod);
    });
  });

  cartEl.querySelectorAll("[data-price-idx]").forEach((inp) => {
    inp.addEventListener("change", () => {
      const i = Number(inp.getAttribute("data-price-idx"));
      state.cart[i].precioUnitarioVentaCents = pesosToCents(inp.value);
      renderCart();
    });
  });

  const det = calcularDetalleVenta(state.cart, totalCostoAplicado, state.settings.sellerPct);
  previewEl.innerHTML = `
    <div>Cobro total: <strong>${formatMXN(det.ingresoTotalCents)}</strong></div>
    <div>Recompra a separar: <strong>${formatMXN(det.recompraCents)}</strong></div>
    <div>Utilidad: <strong>${formatMXN(det.utilidadCents)}</strong></div>
    <div>Vendedor (${det.sellerPct}%): <strong>${formatMXN(det.vendedorCents)}</strong> · Inversionista (${det.investorPct}%): <strong>${formatMXN(det.inversionistaUtilidadCents)}</strong></div>
    <div>Entregar al inversionista: <strong>${formatMXN(det.entregarInversionistaCents)}</strong></div>
  `;

  warnEl.style.display = det.utilidadCents < 0 ? "block" : "none";
  btnCharge.textContent = `COBRAR ${formatMXN(det.ingresoTotalCents)}`;
}

async function handleChargeSale() {
  const errEl = document.getElementById("sellError");
  errEl.style.display = "none";

  if (state.cart.length === 0) {
    errEl.textContent = "Agrega al menos una gorra antes de cobrar.";
    errEl.style.display = "block";
    return;
  }

  const fecha = document.getElementById("sellDate").value || todayISO();
  const metodoPago = document.getElementById("sellPayMethod").value;

  let costoTotalCents = 0;
  const itemsCopy = [];
  const simSales = state.sales.slice();

  try {
    for (let i = 0; i < state.cart.length; i++) {
      const c = state.cart[i];
      const fifo = consumirFIFOProducto(state.purchases, simSales, c.productoId, c.cantidad);
      costoTotalCents += fifo.costoAplicadoCents;
      const prod = state.products.find((p) => p.id === c.productoId);
      itemsCopy.push({
        productoId: c.productoId,
        nombreProducto: prod ? prod.nombre : c.productoId,
        cantidad: c.cantidad,
        precioUnitarioVentaCents: c.precioUnitarioVentaCents,
        costoAplicadoItemCents: fifo.costoAplicadoCents
      });
      simSales.push({
        id: "sim_sale_" + i,
        fecha,
        createdAt: new Date(Date.now() + i).toISOString(),
        estado: "ACTIVA",
        items: [{ productoId: c.productoId, cantidad: c.cantidad }]
      });
    }
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.display = "block";
    return;
  }

  const det = calcularDetalleVenta(itemsCopy, costoTotalCents, state.settings.sellerPct);

  if (det.utilidadCents < 0 && !document.getElementById("confirmLossCheck").checked) {
    errEl.textContent = "Marca la casilla de confirmación para registrar una venta con utilidad negativa.";
    errEl.style.display = "block";
    return;
  }

  const saleRecord = {
    id: uid("sale"),
    fecha,
    createdAt: nowISOString(),
    metodoPago,
    vendedorId: state.currentUser ? state.currentUser.id : "",
    vendedorNombre: state.currentUser ? state.currentUser.nombre : "Usuario",
    items: itemsCopy,
    totalCobradoCents: det.ingresoTotalCents,
    costoAplicadoCents: det.costoAplicadoCents,
    recompraCents: det.recompraCents,
    utilidadCents: det.utilidadCents,
    reparto: {
      sellerPct: det.sellerPct,
      investorPct: det.investorPct,
      vendedorCents: det.vendedorCents,
      inversionistaUtilidadCents: det.inversionistaUtilidadCents,
      entregarInversionistaCents: det.entregarInversionistaCents
    },
    estado: "ACTIVA",
    motivoAnulacion: "",
    solicitudAnulacion: null
  };

  await dbPut("sales", saleRecord);
  state.sales.push(saleRecord);
  state.cart = [];

  document.getElementById("saleReceiptContent").innerHTML = `
    <p><strong>Cobrado:</strong> ${formatMXN(saleRecord.totalCobradoCents)} (${saleRecord.metodoPago})</p>
    <p><strong>Recompra a separar:</strong> ${formatMXN(saleRecord.recompraCents)}</p>
    <p><strong>Utilidad:</strong> ${formatMXN(saleRecord.utilidadCents)}</p>
    <p><strong>Parte vendedor (${det.sellerPct}%):</strong> ${formatMXN(det.vendedorCents)}</p>
    <p><strong>Parte utilidad inversionista (${det.investorPct}%):</strong> ${formatMXN(det.inversionistaUtilidadCents)}</p>
    <p><strong>Entregar al inversionista:</strong> ${formatMXN(det.entregarInversionistaCents)}</p>
    <p class="muted">Registró: ${escapeHtml(saleRecord.vendedorNombre)} · ${saleRecord.fecha}</p>
  `;
  document.getElementById("saleReceiptCard").style.display = "block";
  renderSell();
}

/* ==========================================================================
   COMPRAR (LOTE)
   ========================================================================== */

function renderBuy() {
  document.getElementById("buyDate").value = todayISO();
  document.getElementById("buyError").style.display = "none";

  const sel = document.getElementById("buyProductSelect");
  sel.innerHTML = `<option value="__NEW__">+ Nuevo producto</option>`;
  for (const p of state.products) {
    if (p.activo === false) continue;
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = `${p.nombre}${p.modeloColor ? ` (${p.modeloColor})` : ""}`;
    sel.appendChild(opt);
  }

  if (state.products.filter((p) => p.activo !== false).length > 0) {
    sel.value = state.products.filter((p) => p.activo !== false)[0].id;
  } else {
    sel.value = "__NEW__";
  }

  toggleNewProductFields();
  updateBuyLiveCost();
}

function toggleNewProductFields() {
  const val = document.getElementById("buyProductSelect").value;
  document.getElementById("newProductFields").style.display = val === "__NEW__" ? "block" : "none";
}

function updateBuyLiveCost() {
  const qty = parseInt(document.getElementById("buyQty").value, 10);
  const unitCents = pesosToCents(document.getElementById("buyUnitPrice").value);
  const extraCents = pesosToCents(document.getElementById("buyExtraCosts").value);
  const box = document.getElementById("buyLiveCostBox");

  if (!Number.isInteger(qty) || qty <= 0) {
    box.innerHTML = `Costo unitario real en vivo: <strong>$0.00</strong>`;
    return;
  }

  const realUnit = calcularCostoUnitarioReal(qty, unitCents, extraCents);
  const totalLot = Math.round(qty * unitCents + extraCents);
  box.innerHTML = `
    Costo unitario real en vivo: <strong>${formatMXN(realUnit)}</strong><br/>
    <span class="muted">Total del lote: ${formatMXN(totalLot)}</span>
  `;
}

async function handleBuySubmit(e) {
  e.preventDefault();
  const errEl = document.getElementById("buyError");
  errEl.style.display = "none";

  if (state.currentUser?.rol !== "INVERSIONISTA") {
    errEl.textContent = "Solo el INVERSIONISTA puede registrar compras.";
    errEl.style.display = "block";
    return;
  }

  const fecha = document.getElementById("buyDate").value || todayISO();
  let productoId = document.getElementById("buyProductSelect").value;
  const qty = parseInt(document.getElementById("buyQty").value, 10);
  const unitPriceCents = pesosToCents(document.getElementById("buyUnitPrice").value);
  const extraCostsCents = pesosToCents(document.getElementById("buyExtraCosts").value);
  const lugar = document.getElementById("buyPlace").value.trim();
  const origenDinero = document.getElementById("buyFunding").value;
  const nota = document.getElementById("buyNote").value.trim();

  if (!Number.isInteger(qty) || qty <= 0 || unitPriceCents < 0 || extraCostsCents < 0) {
    errEl.textContent = "Verifica cantidad (≥1) y montos válidos.";
    errEl.style.display = "block";
    return;
  }

  const totalLoteCents = Math.round(qty * unitPriceCents + extraCostsCents);

  if (origenDinero === "FONDO_RECOMPRA") {
    const fondoActual = calcularFondoRecompra(state.sales, state.purchases);
    if (totalLoteCents > fondoActual) {
      errEl.textContent = `Fondo de recompra insuficiente (${formatMXN(fondoActual)} disponible, lote de ${formatMXN(totalLoteCents)}).`;
      errEl.style.display = "block";
      return;
    }
  }

  if (productoId === "__NEW__") {
    const name = document.getElementById("newProdName").value.trim();
    const modelColor = document.getElementById("newProdModelColor").value.trim();
    const sugPriceCents = pesosToCents(document.getElementById("newProdSuggestedPrice").value);
    const minStock = parseInt(document.getElementById("newProdMinStock").value, 10) || 0;

    if (!name) {
      errEl.textContent = "Ingresa el nombre del nuevo producto.";
      errEl.style.display = "block";
      return;
    }

    const newProd = {
      id: uid("prod"),
      nombre: name,
      modeloColor,
      fotoDataUrl: state.pendingPhotoDataUrl || "",
      precioSugeridoCents: sugPriceCents,
      stockMinimo: minStock,
      activo: true,
      createdAt: nowISOString()
    };
    await dbPut("products", newProd);
    state.products.push(newProd);
    productoId = newProd.id;
  }

  const costoUnitarioCents = calcularCostoUnitarioReal(qty, unitPriceCents, extraCostsCents);
  const purchaseRecord = {
    id: uid("buy"),
    fecha,
    createdAt: nowISOString(),
    lugar,
    productoId,
    cantidad: qty,
    precioUnitarioCents: unitPriceCents,
    gastosExtraCents: extraCostsCents,
    costoUnitarioCents,
    totalLoteCents,
    origenDinero,
    usuarioId: state.currentUser.id,
    usuarioNombre: state.currentUser.nombre,
    nota,
    estado: "ACTIVA",
    motivoAnulacion: "",
    solicitudAnulacion: null
  };

  await dbPut("purchases", purchaseRecord);
  state.purchases.push(purchaseRecord);
  state.pendingPhotoDataUrl = "";
  document.getElementById("buyForm").reset();
  document.getElementById("newProdPhotoPreview").innerHTML = "";
  showScreen("inventory");
}

/* ==========================================================================
   INVENTARIO
   ========================================================================== */

function renderInventory() {
  const listEl = document.getElementById("inventoryList");
  listEl.innerHTML = "";

  const valData = calcularInventarioValorizado(state.products, state.purchases, state.sales);
  const activeProds = state.products.filter((p) => p.activo !== false);

  if (activeProds.length === 0) {
    listEl.innerHTML = `<p class="muted">Sin productos en inventario.</p>`;
    return;
  }

  for (const prod of activeProds) {
    const info = valData.perProduct[prod.id] || { qty: 0, valueCents: 0 };
    const isLow = info.qty <= Number(prod.stockMinimo || 0);
    const avgCost = info.qty > 0 ? Math.floor(info.valueCents / info.qty) : 0;

    const div = document.createElement("div");
    div.className = `inv-item ${isLow ? "low-stock" : ""}`;
    div.innerHTML = `
      <div class="flex-between">
        <div>
          <strong>${escapeHtml(prod.nombre)}</strong>
          ${prod.modeloColor ? `<span class="muted">· ${escapeHtml(prod.modeloColor)}</span>` : ""}
        </div>
        ${isLow ? `<span class="badge-alert">STOCK BAJO (mín ${prod.stockMinimo || 0})</span>` : ""}
      </div>
      <div class="mt-12">
        Existencia: <strong>${info.qty}</strong> · Costo prom. lote: <strong>${formatMXN(avgCost)}</strong> · Valorizado: <strong>${formatMXN(info.valueCents)}</strong>
      </div>
      <div class="muted">Precio sugerido: ${formatMXN(prod.precioSugeridoCents || 0)}</div>
    `;
    listEl.appendChild(div);
  }
}

async function handleSaveQuickProduct() {
  const errEl = document.getElementById("qProdError");
  errEl.style.display = "none";
  const name = document.getElementById("qProdName").value.trim();
  if (!name) {
    errEl.textContent = "El nombre es obligatorio.";
    errEl.style.display = "block";
    return;
  }

  const prod = {
    id: uid("prod"),
    nombre: name,
    modeloColor: document.getElementById("qProdColor").value.trim(),
    fotoDataUrl: state.quickPhotoDataUrl || "",
    precioSugeridoCents: pesosToCents(document.getElementById("qProdPrice").value),
    stockMinimo: parseInt(document.getElementById("qProdMin").value, 10) || 0,
    activo: true,
    createdAt: nowISOString()
  };

  await dbPut("products", prod);
  state.products.push(prod);
  state.quickPhotoDataUrl = "";
  document.getElementById("qProdName").value = "";
  document.getElementById("qProdColor").value = "";
  document.getElementById("qProdPhotoPreview").innerHTML = "";
  document.getElementById("quickAddProductBox").style.display = "none";
  renderInventory();
}

/* ==========================================================================
   REPORTES + ANULACIÓN / SOLICITUD DE ANULACIÓN
   ========================================================================== */

function getFilteredSalesForReports() {
  const start = document.getElementById("rangeStart").value;
  const end = document.getElementById("rangeEnd").value;
  const { start: s, end: e } = getPeriodRange(state.reportPeriod, start, end);
  let rows = filtrarPorFecha(state.sales, s, e);

  if (state.currentUser?.rol === "VENDEDOR") {
    rows = rows.filter((r) => r.vendedorId === state.currentUser.id);
  }
  return rows.slice().sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
}

function getFilteredPurchasesForReports() {
  const start = document.getElementById("rangeStart").value;
  const end = document.getElementById("rangeEnd").value;
  const { start: s, end: e } = getPeriodRange(state.reportPeriod, start, end);
  const rows = filtrarPorFecha(state.purchases, s, e);
  return rows.slice().sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
}

function renderReports() {
  const isInvestor = state.currentUser?.rol === "INVERSIONISTA";
  const salesRows = getFilteredSalesForReports();
  const activeSales = salesRows.filter((s) => s.estado === "ACTIVA");

  const ventasCents = activeSales.reduce((acc, s) => acc + Number(s.totalCobradoCents || 0), 0);
  const utilidadCents = activeSales.reduce((acc, s) => acc + Number(s.utilidadCents || 0), 0);
  const totalInvertidoCents = calcularTotalInvertido(state.purchases);
  const fondoRecompraCents = calcularFondoRecompra(state.sales, state.purchases);
  const invValCents = calcularInventarioValorizado(state.products, state.purchases, state.sales).totalCents;

  const kpisEl = document.getElementById("reportKpis");
  if (isInvestor) {
    kpisEl.innerHTML = `
      <div class="kpi-card"><div class="kpi-label">Ventas (periodo)</div><div class="kpi-value">${formatMXN(ventasCents)}</div></div>
      <div class="kpi-card"><div class="kpi-label">Utilidad (periodo)</div><div class="kpi-value">${formatMXN(utilidadCents)}</div></div>
      <div class="kpi-card"><div class="kpi-label">Fondo de recompra</div><div class="kpi-value">${formatMXN(fondoRecompraCents)}</div></div>
      <div class="kpi-card"><div class="kpi-label">Inventario valorizado</div><div class="kpi-value">${formatMXN(invValCents)}</div></div>
      <div class="kpi-card" style="grid-column: span 2;"><div class="kpi-label">Total invertido (Inversión nueva)</div><div class="kpi-value">${formatMXN(totalInvertidoCents)}</div></div>
    `;
  } else {
    const miComision = activeSales.reduce((acc, s) => acc + Number(s.reparto?.vendedorCents || 0), 0);
    kpisEl.innerHTML = `
      <div class="kpi-card"><div class="kpi-label">Mis ventas (periodo)</div><div class="kpi-value">${formatMXN(ventasCents)}</div></div>
      <div class="kpi-card"><div class="kpi-label">Mi utilidad (periodo)</div><div class="kpi-value">${formatMXN(miComision)}</div></div>
    `;
  }

  const topMap = {};
  for (const s of activeSales) {
    for (const it of s.items || []) {
      topMap[it.productoId] = (topMap[it.productoId] || 0) + Number(it.cantidad || 0);
    }
  }
  const topArr = Object.entries(topMap)
    .map(([pid, qty]) => {
      const p = state.products.find((x) => x.id === pid);
      return { nombre: p ? p.nombre : pid, qty };
    })
    .sort((a, b) => b.qty - a.qty);

  document.getElementById("reportTopProducts").innerHTML =
    topArr.length === 0
      ? `<p class="muted">Sin ventas activas en el periodo.</p>`
      : topArr.map((t) => `<div class="tx-item"><strong>${escapeHtml(t.nombre)}</strong> — ${t.qty} pzas</div>`).join("");

  const salesHistEl = document.getElementById("reportSalesHistory");
  if (salesRows.length === 0) {
    salesHistEl.innerHTML = `<p class="muted">Sin ventas en el periodo.</p>`;
  } else {
    salesHistEl.innerHTML = "";
    for (const s of salesRows) {
      const div = document.createElement("div");
      div.className = "tx-item";
      const itemsText = (s.items || []).map((i) => `${i.cantidad}x ${escapeHtml(i.nombreProducto)}`).join(", ");
      const statusBadge =
        s.estado === "ANULADA"
          ? `<span class="badge-void">ANULADA</span> <span class="muted">${escapeHtml(s.motivoAnulacion || "")}</span>`
          : s.solicitudAnulacion
            ? `<span class="badge-req">SOLICITUD ANULAR</span> <span class="muted">${escapeHtml(s.solicitudAnulacion.motivo || "")}</span>`
            : "";

      let actionBtn = "";
      if (s.estado === "ACTIVA") {
        actionBtn = isInvestor
          ? `<button type="button" class="btn-danger btn-sm mt-12" data-void-sale="${s.id}">Anular venta</button>`
          : `<button type="button" class="btn-secondary btn-sm mt-12" data-req-sale="${s.id}">Solicitar anulación</button>`;
      }

      div.innerHTML = `
        <div class="flex-between"><strong>${s.fecha} · ${formatMXN(s.totalCobradoCents)}</strong>${statusBadge}</div>
        <div>${itemsText}</div>
        <div class="muted">Utilidad: ${formatMXN(s.utilidadCents)} · Recompra: ${formatMXN(s.recompraCents)} · Por: ${escapeHtml(s.vendedorNombre || "")}</div>
        ${actionBtn}
      `;
      salesHistEl.appendChild(div);
    }
  }

  const purCard = document.getElementById("reportPurchasesHistory").parentElement;
  if (!isInvestor) {
    purCard.style.display = "none";
  } else {
    purCard.style.display = "block";
    const purRows = getFilteredPurchasesForReports();
    const purEl = document.getElementById("reportPurchasesHistory");
    if (purRows.length === 0) {
      purEl.innerHTML = `<p class="muted">Sin compras en el periodo.</p>`;
    } else {
      purEl.innerHTML = "";
      for (const p of purRows) {
        const prod = state.products.find((x) => x.id === p.productoId);
        const div = document.createElement("div");
        div.className = "tx-item";
        const badge =
          p.estado === "ANULADA"
            ? `<span class="badge-void">ANULADA</span> <span class="muted">${escapeHtml(p.motivoAnulacion || "")}</span>`
            : "";
        const btnVoid =
          p.estado === "ACTIVA"
            ? `<button type="button" class="btn-danger btn-sm mt-12" data-void-pur="${p.id}">Anular compra</button>`
            : "";
        div.innerHTML = `
          <div class="flex-between"><strong>${p.fecha} · ${p.cantidad}x ${escapeHtml(prod ? prod.nombre : p.productoId)}</strong>${badge}</div>
          <div>Total lote: <strong>${formatMXN(p.totalLoteCents)}</strong> · Unitario real: <strong>${formatMXN(p.costoUnitarioCents)}</strong></div>
          <div class="muted">Origen: ${p.origenDinero} · Lugar: ${escapeHtml(p.lugar || "-")}</div>
          ${btnVoid}
        `;
        purEl.appendChild(div);
      }
    }
  }

  document.querySelectorAll("[data-void-sale]").forEach((b) =>
    b.addEventListener("click", () => openVoidModal("SALE", b.getAttribute("data-void-sale"), false))
  );
  document.querySelectorAll("[data-req-sale]").forEach((b) =>
    b.addEventListener("click", () => openVoidModal("SALE", b.getAttribute("data-req-sale"), true))
  );
  document.querySelectorAll("[data-void-pur]").forEach((b) =>
    b.addEventListener("click", () => openVoidModal("PURCHASE", b.getAttribute("data-void-pur"), false))
  );
}

function openVoidModal(kind, id, isRequestOnly) {
  const rec =
    kind === "SALE" ? state.sales.find((s) => s.id === id) : state.purchases.find((p) => p.id === id);
  if (!rec) return;

  state.voidTarget = { kind, id, isRequestOnly };
  document.getElementById("voidModalTitle").textContent = isRequestOnly
    ? "Solicitar anulación"
    : kind === "SALE"
      ? "Anular venta"
      : "Anular compra";
  document.getElementById("voidModalDesc").textContent = isRequestOnly
    ? "Tu solicitud quedará registrada para que el INVERSIONISTA la apruebe."
    : "El registro quedará marcado como ANULADA y se excluirá de los cálculos.";
  document.getElementById("voidReasonInput").value = "";
  document.getElementById("voidError").style.display = "none";
  document.getElementById("voidModal").style.display = "flex";
}

async function handleConfirmVoid() {
  const reason = document.getElementById("voidReasonInput").value.trim();
  const errEl = document.getElementById("voidError");
  if (!reason) {
    errEl.textContent = "Escribe el motivo.";
    errEl.style.display = "block";
    return;
  }

  const { kind, id, isRequestOnly } = state.voidTarget || {};
  if (!id) return;

  if (kind === "SALE") {
    const sale = state.sales.find((s) => s.id === id);
    if (!sale) return;
    if (isRequestOnly) {
      sale.solicitudAnulacion = {
        por: state.currentUser?.nombre || "Vendedor",
        motivo: reason,
        fecha: nowISOString()
      };
    } else {
      sale.estado = "ANULADA";
      sale.motivoAnulacion = reason;
      sale.anuladaPor = state.currentUser?.nombre || "Inversionista";
      sale.anuladaAt = nowISOString();
    }
    await dbPut("sales", sale);
  } else {
    const pur = state.purchases.find((p) => p.id === id);
    if (!pur) return;
    pur.estado = "ANULADA";
    pur.motivoAnulacion = reason;
    pur.anuladaPor = state.currentUser?.nombre || "Inversionista";
    pur.anuladaAt = nowISOString();
    await dbPut("purchases", pur);
  }

  document.getElementById("voidModal").style.display = "none";
  state.voidTarget = null;
  renderReports();
}

/* ==========================================================================
   LIQUIDACIÓN
   ========================================================================== */

function renderSettlement() {
  const { start, end } = getPeriodRange(state.settlementPeriod, null, null);
  const activeSales = filtrarPorFecha(state.sales, start, end).filter((s) => s.estado === "ACTIVA");

  const recompraTotal = activeSales.reduce((a, s) => a + Number(s.recompraCents || 0), 0);
  const utilidadTotal = activeSales.reduce((a, s) => a + Number(s.utilidadCents || 0), 0);
  const vendedorParte = activeSales.reduce((a, s) => a + Number(s.reparto?.vendedorCents || 0), 0);
  const invUtilParte = activeSales.reduce((a, s) => a + Number(s.reparto?.inversionistaUtilidadCents || 0), 0);
  const entregarAlInversionista = recompraTotal + invUtilParte;

  document.getElementById("settlementSummary").innerHTML = `
    <div class="summary-box">
      <p><strong>Recompra a separar:</strong> ${formatMXN(recompraTotal)}</p>
      <p><strong>Utilidad del periodo:</strong> ${formatMXN(utilidadTotal)}</p>
      <p><strong>Parte vendedor:</strong> ${formatMXN(vendedorParte)}</p>
      <p><strong>Parte utilidad inversionista:</strong> ${formatMXN(invUtilParte)}</p>
      <hr/>
      <p style="font-size:20px;"><strong>A entregar al inversionista: ${formatMXN(entregarAlInversionista)}</strong></p>
    </div>
  `;

  const actionArea = document.getElementById("settlementActionArea");
  if (state.currentUser?.rol === "INVERSIONISTA") {
    actionArea.innerHTML = `
      <button type="button" class="btn-primary btn-lg" id="btnMarkSettled">Marcar como liquidado (${todayISO()})</button>
    `;
    document.getElementById("btnMarkSettled").addEventListener("click", async () => {
      const rec = {
        id: uid("set"),
        fechaLiquidacion: todayISO(),
        createdAt: nowISOString(),
        periodo: state.settlementPeriod,
        entregarAlInversionistaCents: entregarAlInversionista,
        vendedorCents: vendedorParte,
        recompraCents: recompraTotal,
        registradoPor: state.currentUser.nombre
      };
      await dbPut("settlements", rec);
      state.settlements.push(rec);
      renderSettlement();
    });
  } else {
    actionArea.innerHTML = `<p class="muted">Solo el INVERSIONISTA puede marcar como liquidado.</p>`;
  }

  const logEl = document.getElementById("settlementLog");
  if (state.settlements.length === 0) {
    logEl.innerHTML = `<p class="muted">Aún no hay liquidaciones marcadas.</p>`;
  } else {
    logEl.innerHTML = state.settlements
      .slice()
      .reverse()
      .map(
        (s) => `
        <div class="tx-item">
          <strong>Liquidado el ${s.fechaLiquidacion}</strong> (${s.periodo})<br/>
          Entregado a inversionista: <strong>${formatMXN(s.entregarAlInversionistaCents)}</strong> · Vendedor: ${formatMXN(s.vendedorCents)}
        </div>
      `
      )
      .join("");
  }
}

/* ==========================================================================
   AJUSTES, RESPALDO Y COMPARTIR
   ========================================================================== */

function renderSettings() {
  const isInvestor = state.currentUser?.rol === "INVERSIONISTA";
  const sellerPct = Number(state.settings.sellerPct ?? 50);

  document.getElementById("splitConfigBox").style.display = isInvestor ? "block" : "none";
  document.getElementById("splitReadonlyMsg").style.display = isInvestor ? "none" : "block";
  document.getElementById("sellerPctInput").value = sellerPct;
  document.getElementById("investorPctDisplay").value = `${100 - sellerPct}%`;

  const pinSel = document.getElementById("changePinUserSelect");
  pinSel.innerHTML = "";
  for (const u of state.users) {
    const opt = document.createElement("option");
    opt.value = u.id;
    opt.textContent = `${u.nombre} (${u.rol})`;
    pinSel.appendChild(opt);
  }
  document.getElementById("newPinValue").value = "";
  document.getElementById("pinChangeError").style.display = "none";
  document.getElementById("settingsFeedback").style.display = "none";
}

function showSettingsFeedback(msg) {
  const el = document.getElementById("settingsFeedback");
  el.textContent = msg;
  el.style.display = "block";
}

async function handleSaveSplit() {
  if (state.currentUser?.rol !== "INVERSIONISTA") return;
  let pct = parseInt(document.getElementById("sellerPctInput").value, 10);
  if (!Number.isInteger(pct) || pct < 0 || pct > 100) pct = 50;
  state.settings = { id: "main", sellerPct: pct };
  await dbPut("settings", state.settings);
  document.getElementById("investorPctDisplay").value = `${100 - pct}%`;
  showSettingsFeedback(`Reparto guardado: ${pct}% vendedor / ${100 - pct}% inversionista.`);
}

async function handleSavePin() {
  const errEl = document.getElementById("pinChangeError");
  errEl.style.display = "none";
  const uidSel = document.getElementById("changePinUserSelect").value;
  const newPin = document.getElementById("newPinValue").value.trim();

  if (!/^\d{4}$/.test(newPin)) {
    errEl.textContent = "El PIN debe ser de 4 dígitos.";
    errEl.style.display = "block";
    return;
  }

  const target = state.users.find((u) => u.id === uidSel);
  if (!target) return;
  target.pinHash = hashPin(newPin);
  await dbPut("users", target);
  document.getElementById("newPinValue").value = "";
  showSettingsFeedback(`PIN actualizado para ${target.nombre}.`);
}

function buildSummaryText() {
  const activeSales = state.sales.filter((s) => s.estado === "ACTIVA");
  const ventas = activeSales.reduce((a, s) => a + Number(s.totalCobradoCents || 0), 0);
  const utilidad = activeSales.reduce((a, s) => a + Number(s.utilidadCents || 0), 0);
  const fondo = calcularFondoRecompra(state.sales, state.purchases);
  const invVal = calcularInventarioValorizado(state.products, state.purchases, state.sales).totalCents;
  const invertido = calcularTotalInvertido(state.purchases);

  return [
    `🧢 *GORRAS POS — Resumen (${todayISO()})*`,
    `• Ventas activas: ${formatMXN(ventas)}`,
    `• Utilidad: ${formatMXN(utilidad)}`,
    `• Fondo de recompra: ${formatMXN(fondo)}`,
    `• Inventario valorizado: ${formatMXN(invVal)}`,
    `• Total invertido: ${formatMXN(invertido)}`
  ].join("\n");
}

async function handleShareSummary() {
  const text = buildSummaryText();
  if (navigator.share) {
    try {
      await navigator.share({ title: "GORRAS POS — Resumen", text });
      return;
    } catch (_) {}
  }
  const waUrl = `https://wa.me/?text=${encodeURIComponent(text)}`;
  window.open(waUrl, "_blank", "noopener");
  showSettingsFeedback("Resumen preparado para WhatsApp.");
}

function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function handleExportJson() {
  const payload = {
    app: "GORRAS_POS",
    version: "1.0",
    exportedAt: nowISOString(),
    data: {
      users: state.users,
      products: state.products,
      purchases: state.purchases,
      sales: state.sales,
      settings: [state.settings],
      settlements: state.settlements
    }
  };
  downloadFile(`gorras-pos-respaldo-${todayISO()}.json`, JSON.stringify(payload, null, 2), "application/json");
  showSettingsFeedback("Respaldo JSON descargado.");
}

async function handleImportJsonFile(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const d = parsed.data || parsed;

    await dbClearAll();
    for (const u of d.users || []) await dbPut("users", u);
    for (const p of d.products || []) await dbPut("products", p);
    for (const b of d.purchases || []) await dbPut("purchases", b);
    for (const s of d.sales || []) await dbPut("sales", s);
    for (const st of d.settings || []) await dbPut("settings", st);
    for (const sl of d.settlements || []) await dbPut("settlements", sl);

    await loadAllData();
    state.currentUser = state.users[0] || null;
    showSettingsFeedback("Respaldo JSON importado correctamente.");
    renderSettings();
  } catch (err) {
    showSettingsFeedback(`Error al importar JSON: ${err.message}`);
  } finally {
    e.target.value = "";
  }
}

function csvCell(val) {
  const s = String(val ?? "");
  return `"${s.replace(/"/g, '""')}"`;
}

function handleExportSalesCsv() {
  const headers = [
    "id",
    "fecha",
    "estado",
    "metodoPago",
    "vendedor",
    "totalCobradoMXN",
    "costoAplicadoMXN",
    "recompraMXN",
    "utilidadMXN",
    "vendedorMXN",
    "inversionistaUtilMXN",
    "entregarInversionistaMXN",
    "motivoAnulacion"
  ];
  const lines = [headers.join(",")];
  for (const s of state.sales) {
    lines.push(
      [
        csvCell(s.id),
        csvCell(s.fecha),
        csvCell(s.estado),
        csvCell(s.metodoPago),
        csvCell(s.vendedorNombre),
        (Number(s.totalCobradoCents || 0) / 100).toFixed(2),
        (Number(s.costoAplicadoCents || 0) / 100).toFixed(2),
        (Number(s.recompraCents || 0) / 100).toFixed(2),
        (Number(s.utilidadCents || 0) / 100).toFixed(2),
        (Number(s.reparto?.vendedorCents || 0) / 100).toFixed(2),
        (Number(s.reparto?.inversionistaUtilidadCents || 0) / 100).toFixed(2),
        (Number(s.reparto?.entregarInversionistaCents || 0) / 100).toFixed(2),
        csvCell(s.motivoAnulacion || "")
      ].join(",")
    );
  }
  downloadFile(`ventas-gorras-${todayISO()}.csv`, lines.join("\n"), "text/csv;charset=utf-8");
  showSettingsFeedback("CSV de ventas exportado.");
}

function handleExportPurchasesCsv() {
  const headers = [
    "id",
    "fecha",
    "estado",
    "productoId",
    "cantidad",
    "precioUnitarioMXN",
    "gastosExtraMXN",
    "costoUnitarioRealMXN",
    "totalLoteMXN",
    "origenDinero",
    "lugar",
    "nota",
    "motivoAnulacion"
  ];
  const lines = [headers.join(",")];
  for (const p of state.purchases) {
    lines.push(
      [
        csvCell(p.id),
        csvCell(p.fecha),
        csvCell(p.estado),
        csvCell(p.productoId),
        p.cantidad,
        (Number(p.precioUnitarioCents || 0) / 100).toFixed(2),
        (Number(p.gastosExtraCents || 0) / 100).toFixed(2),
        (Number(p.costoUnitarioCents || 0) / 100).toFixed(2),
        (Number(p.totalLoteCents || 0) / 100).toFixed(2),
        csvCell(p.origenDinero),
        csvCell(p.lugar || ""),
        csvCell(p.nota || ""),
        csvCell(p.motivoAnulacion || "")
      ].join(",")
    );
  }
  downloadFile(`compras-gorras-${todayISO()}.csv`, lines.join("\n"), "text/csv;charset=utf-8");
  showSettingsFeedback("CSV de compras exportado.");
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/* ==========================================================================
   INICIALIZACIÓN Y EVENTOS (solo si existe #appMain en el DOM)
   ========================================================================== */

function bindEvents() {
  document.getElementById("btnBack").addEventListener("click", goBack);
  document.getElementById("btnLock").addEventListener("click", () => {
    state.currentUser = null;
    showScreen("login", false);
  });

  window.addEventListener("online", updateTopbar);
  window.addEventListener("offline", updateTopbar);

  document.getElementById("setupForm").addEventListener("submit", handleSetupSubmit);
  document.getElementById("btnPinSubmit").addEventListener("click", handlePinLogin);
  document.getElementById("btnPinCancel").addEventListener("click", () => {
    document.getElementById("pinPanel").style.display = "none";
  });

  document.querySelectorAll(".tile[data-nav]").forEach((tile) => {
    tile.addEventListener("click", () => {
      const dest = tile.getAttribute("data-nav");
      if (dest === "buy" && state.currentUser?.rol !== "INVERSIONISTA") {
        alert("Solo el INVERSIONISTA puede registrar compras.");
        return;
      }
      showScreen(dest);
    });
  });

  document.getElementById("btnClearCart").addEventListener("click", () => {
    state.cart = [];
    renderSell();
  });
  document.getElementById("btnCharge").addEventListener("click", handleChargeSale);
  document.getElementById("btnNewSale").addEventListener("click", () => {
    document.getElementById("saleReceiptCard").style.display = "none";
    renderSell();
  });

  document.getElementById("buyProductSelect").addEventListener("change", toggleNewProductFields);
  ["buyQty", "buyUnitPrice", "buyExtraCosts"].forEach((id) => {
    document.getElementById(id).addEventListener("input", updateBuyLiveCost);
  });
  document.getElementById("buyForm").addEventListener("submit", handleBuySubmit);
  document.getElementById("newProdPhoto").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      state.pendingPhotoDataUrl = await compressImageTo200KB(file);
      document.getElementById("newProdPhotoPreview").innerHTML = `<img src="${state.pendingPhotoDataUrl}" alt="Vista previa" />`;
    } catch (err) {
      alert(err.message);
      e.target.value = "";
    }
  });

  document.getElementById("btnAddProductQuick").addEventListener("click", () => {
    const box = document.getElementById("quickAddProductBox");
    box.style.display = box.style.display === "none" ? "block" : "none";
  });
  document.getElementById("btnCancelQuickProd").addEventListener("click", () => {
    document.getElementById("quickAddProductBox").style.display = "none";
  });
  document.getElementById("btnSaveQuickProd").addEventListener("click", handleSaveQuickProduct);
  document.getElementById("qProdPhoto").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      state.quickPhotoDataUrl = await compressImageTo200KB(file);
      document.getElementById("qProdPhotoPreview").innerHTML = `<img src="${state.quickPhotoDataUrl}" alt="Vista previa" />`;
    } catch (err) {
      alert(err.message);
      e.target.value = "";
    }
  });

  document.querySelectorAll("[data-period]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-period]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.reportPeriod = btn.getAttribute("data-period");
      document.getElementById("customRangeBox").style.display =
        state.reportPeriod === "RANGO" ? "grid" : "none";
      renderReports();
    });
  });
  document.getElementById("rangeStart").addEventListener("change", renderReports);
  document.getElementById("rangeEnd").addEventListener("change", renderReports);

  document.getElementById("btnCancelVoid").addEventListener("click", () => {
    document.getElementById("voidModal").style.display = "none";
  });
  document.getElementById("btnConfirmVoid").addEventListener("click", handleConfirmVoid);

  document.querySelectorAll("[data-setperiod]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-setperiod]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.settlementPeriod = btn.getAttribute("data-setperiod");
      renderSettlement();
    });
  });

  document.getElementById("sellerPctInput").addEventListener("input", () => {
    const v = parseInt(document.getElementById("sellerPctInput").value, 10);
    const safe = Number.isInteger(v) && v >= 0 && v <= 100 ? v : 50;
    document.getElementById("investorPctDisplay").value = `${100 - safe}%`;
  });
  document.getElementById("btnSaveSplit").addEventListener("click", handleSaveSplit);
  document.getElementById("btnSavePin").addEventListener("click", handleSavePin);
  document.getElementById("btnShareSummary").addEventListener("click", handleShareSummary);
  document.getElementById("btnExportJson").addEventListener("click", handleExportJson);
  document.getElementById("importJsonInput").addEventListener("change", handleImportJsonFile);
  document.getElementById("btnExportSalesCsv").addEventListener("click", handleExportSalesCsv);
  document.getElementById("btnExportPurchasesCsv").addEventListener("click", handleExportPurchasesCsv);
}

async function registerServiceWorker() {
  if ("serviceWorker" in navigator) {
    try {
      await navigator.serviceWorker.register("./sw.js");
    } catch (err) {
      console.warn("SW no registrado:", err);
    }
  }
}

async function initApp() {
  if (!document.getElementById("appMain")) return;
  bindEvents();
  await registerServiceWorker();
  await loadAllData();

  if (state.users.length < 2) {
    showScreen("setup", false);
  } else {
    showScreen("login", false);
  }
}

if (!window.__GORRAS_TEST_MODE__) {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initApp);
  } else {
    initApp();
  }
}
