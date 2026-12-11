// Revisa en Turismo City el precio más barato de cada búsqueda de busquedas.json.
// - La primera vez manda una notificación (ntfy) con todos los precios.
// - Después solo avisa si alguna búsqueda queda MÁS BARATA que el último precio que te pasó.
// Precios en dólares, precio TOTAL de todos los pasajeros.
const { chromium } = require('playwright');
const fs = require('fs');

const TOPIC = process.env.NTFY_TOPIC;
const ARCHIVO = 'precio.json';

if (!TOPIC) {
  console.error('Falta el secreto NTFY_TOPIC');
  process.exit(1);
}

const busquedas = JSON.parse(fs.readFileSync('busquedas.json', 'utf8'));
const guardado = fs.existsSync(ARCHIVO) ? JSON.parse(fs.readFileSync(ARCHIVO, 'utf8')) : {};

// "07/01/2027" -> "07-01-2027"
const fecha = (f) => f.trim().replace(/\//g, '-');

function armarUrl(b) {
  const o = b.origen.toUpperCase();
  const d = b.destino.toUpperCase();
  let s = `${o}-${d}.${fecha(b.ida)}`;
  if (b.vuelta) s += `.${d}-${o}.${fecha(b.vuelta)}`;
  const adultos = b.adultos || 1;
  const ninos = b.ninos || 0;
  let url =
    `https://www.turismocity.com.ar/vuelos/resultados-a-destino-${d}?s=${s}` +
    `&cabinClass=Economy&currency=USD&adults=${adultos}&numAdults=${adultos}`;
  if (ninos > 0) {
    url += `&kids=${ninos}`;
    for (let i = 0; i < ninos; i++) url += `&kidsAge.${i}=D`;
  }
  return url;
}

async function leerPrecio(page, url) {
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await page.waitForFunction(
      () => /\d+ de \d+ resultados|Just a moment|Verify you are human|Verificación de seguridad/.test(document.body.innerText),
      null,
      { timeout: 120000 }
    );
    const t0 = await page.evaluate(() => document.body.innerText);
    if (/Just a moment|Verify you are human|Verificación de seguridad/.test(t0)) {
      throw new Error('Turismo City mostró la verificación anti-bots');
    }
    // Los resultados llegan de a poco: esperamos a que el total deje de cambiar.
    let anterior = '';
    for (let i = 0; i < 12; i++) {
      await page.waitForTimeout(5000);
      const actual = await page.evaluate(
        () => (document.body.innerText.match(/\d+ de \d+ resultados/) || [''])[0]
      );
      if (actual === anterior) break;
      anterior = actual;
    }
    const precios = await page.evaluate(() => {
      const t = document.body.innerText;
      const resto = t.slice(t.search(/\d+ de \d+ resultados/));
      return [...resto.matchAll(/USD\s?([\d.,]+)/g)]
        .map((m) => Number(m[1].replace(/[.,]/g, '')))
        .filter((n) => n > 0);
    });
    if (!precios.length) throw new Error('No encontré precios en la página');
    return Math.min(...precios);
  } catch (e) {
    // Diagnóstico: qué se ve en la página cuando falla
    try {
      console.error('  título:', await page.title());
      console.error('  texto:', (await page.evaluate(() => document.body.innerText)).slice(0, 400).replace(/\s+/g, ' '));
      fs.mkdirSync('debug', { recursive: true });
      await page.screenshot({ path: `debug/error-${Date.now()}.png` });
    } catch {}
    throw e;
  }
}

// Manda la notificación a ntfy. Cada búsqueda lleva su botón para abrirla en Turismo City.
async function notificar(titulo, texto, links, prioridad) {
  const r = await fetch('https://ntfy.sh/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      topic: TOPIC,
      title: titulo,
      message: texto,
      tags: ['airplane'],
      priority: prioridad,
      actions: links.slice(0, 3).map((l) => ({ action: 'view', label: l.label, url: l.url })),
    }),
  });
  console.log(`ntfy: HTTP ${r.status}`);
  if (!r.ok) throw new Error('No se pudo mandar la notificación');
}

const usd = (n) => `USD ${n.toLocaleString('es-AR')}`;

async function revisarTodo(page) {
  const nuevas = []; // búsquedas que se revisan por primera vez
  const bajas = [];  // búsquedas que bajaron respecto del último precio avisado
  let errores = 0;

  const fallidas = [];
  async function procesar(b, esReintento) {
    const url = armarUrl(b);
    const nom = b.etiqueta || b.nombre; // nombre que se muestra en el aviso
    try {
      const precio = await leerPrecio(page, url);
      const avisado = guardado[b.nombre]?.avisado ?? null;
      console.log(`${b.nombre}: ${usd(precio)} (último avisado: ${avisado ? usd(avisado) : '—'})`);

      if (avisado === null) {
        nuevas.push({ texto: `• ${nom}: ${usd(precio)}`, label: nom, url, precio });
        guardado[b.nombre] = { avisado: precio };
      } else if (precio < avisado) {
        bajas.push({ texto: `• ${nom}: ${usd(avisado)} → ${usd(precio)} (−${usd(avisado - precio)})`, label: nom, url, precio });
        guardado[b.nombre].avisado = precio;
      }
      guardado[b.nombre].ultimo_visto = precio;
    } catch (e) {
      console.error(`${b.nombre}: error`, e.message);
      if (!esReintento) fallidas.push(b);
      else errores++;
    }
  }

  for (const b of busquedas) await procesar(b, false);
  // La primera carga suele mostrar la pantalla de "un momento": reintentamos al final las que fallaron.
  for (const b of fallidas) await procesar(b, true);

  try {
    if (bajas.length) {
      bajas.sort((a, b) => a.precio - b.precio);
      await notificar('✈️ ¡Bajó el vuelo!', bajas.map((x) => x.texto).join('\n'), bajas, 4);
    }
    if (nuevas.length) {
      // Ordenadas de la más barata a la más cara; los botones son de las 3 más baratas.
      nuevas.sort((a, b) => a.precio - b.precio);
      await notificar('✈️ Vigilando vuelos (precio total, 6 pasajeros)', nuevas.map((x) => x.texto).join('\n'), nuevas, 3);
    }
  } catch (e) {
    // Si no se pudo avisar, no guardamos: así lo vuelve a intentar en la próxima vuelta.
    console.error(e.message);
    return busquedas.length;
  }

  fs.writeFileSync(ARCHIVO, JSON.stringify(guardado, null, 2) + '\n');
  return errores;
}

(async () => {
  const browser = await chromium.launch({ headless: true, channel: 'chromium' });
  const contexto = await browser.newContext({
    locale: 'es-AR',
    timezoneId: 'America/Argentina/Buenos_Aires',
    viewport: { width: 1366, height: 900 },
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  });
  const page = await contexto.newPage();
  // Cada ejecución sigue revisando durante DURACION_MINUTOS, cada INTERVALO_MINUTOS.
  const fin = Date.now() + Number(process.env.DURACION_MINUTOS || 0) * 60000;
  const intervalo = Number(process.env.INTERVALO_MINUTOS || 30) * 60000;
  let fallasSeguidas = 0;
  while (true) {
    console.log(`--- Revisión ${new Date().toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' })}`);
    const errores = await revisarTodo(page);
    fallasSeguidas = errores === busquedas.length ? fallasSeguidas + 1 : 0;
    if (fallasSeguidas >= 3) {
      await notificar('⚠️ Monitor de vuelos con problemas', 'No pude leer ningún precio 3 veces seguidas. Puede que Turismo City lo esté bloqueando.', [], 4).catch(() => {});
      fallasSeguidas = 0;
    }
    if (Date.now() + intervalo > fin) break;
    console.log(`Próxima revisión en ${intervalo / 60000} min`);
    await new Promise((r) => setTimeout(r, intervalo));
  }
  await browser.close();
})();
