# Pruebas con emisores de IEM Shure

Preparado el 28-10-2026 para cuando estén disponibles los emisores PSM 1000 (P10T) y Axient Digital PSM (ADTD/ADTQ). Probado el 22-12-2026 con un P10T, un AD4D y un ULXD4D (ver abajo).

## Para qué

El line check guiado podrá comprobar los monitores: "Manda señal al Aux 3" y ✓ cuando el emisor de ese bus la recibe. Para eso hay que saber qué manda cada emisor de nivel de audio por red:

- **PSM 1000 (P10T):** con `< SET x METER_RATE <ms> >` (`x` = canal del emisor) manda `< REPORT x AUDIO_IN_LVL_L valor >` y `_R` unas 5 veces por segundo. **Escala medida** con tono a −18, −28 y −38: lineal en amplitud, **dB = 20·log10(valor / 16777216)** (−38 → 187 044, −28 → 615 130). En reposo da 200–800 (unos −90 dB). A −18 el valor (1 146 850) sale unos 4 dB por debajo: el limitador del P10T ya comprime ahí.
- **Descubrimiento:** los tres equipos (P10T, AD4D, ULXD4D) se anuncian cada 4 s por multicast 239.255.254.253:8427 con su modelo (`acn-fctn=PSM1000_TX`, `AD4D_RX`, `ULXD2_RX`) y su IP.
- **Ojo con varias redes 169.254 a la vez:** macOS manda esas IPs por la wifi si no se fuerza el adaptador (`nc -b en8`, `ping -b en8`, o `LOCAL=<IP del adaptador>` en los scripts).
- **Axient Digital PSM:** Shure no ha publicado sus comandos de red. Probablemente se parezcan a los de los receptores Axient Digital (`METER_RATE` y mensajes `SAMPLE`), pero hay que comprobarlo.

La interfaz ya está preparada (Ajustes → Emisores de IEM Shure y el line check de buses), pero sin comunicación con los emisores: el servidor guarda la configuración en `iem.json` y, con una mesa real, el line check muestra «sin comprobar». Con el simulador de line check (`SIM_LINECHECK=1`), el driver simula lo que recibe cada emisor (`iemInput`). Falta un driver que pida y lea el nivel de entrada de los emisores reales, con lo que salga del sondeo. Ese driver tendrá también que responder a «Leer del emisor» (`iemDetect(ip)` en el servidor) con el modelo, los canales, el modo de cada canal (mono, estéreo o 2 monos) y su nombre: en el sondeo, pon algún canal del ADTQ en 2 monos y otro en estéreo para ver qué parámetro cambia.

## Descubrimiento de los equipos

Ajustes → Emisores de IEM → **Buscar** encuentra los equipos de la red de un adaptador. Hoy lo hace recorriendo la red (pregunta el modelo a cada dirección por TCP 2202). Lo previsto es usar el descubrimiento de Shure, el de Wireless Workbench, en `shureDiscover()` de `server.js`; si no está o no encuentra nada, se sigue recorriendo la red.

Para ver cómo se anuncian, con los equipos encendidos en la red:

    node tools/shure-pruebas/escuchar-descubrimiento.js en9 60

Escucha (sin mandar nada) SLP (239.255.255.253:427), mDNS (224.0.0.251:5353) y el multicast que podría usar Shure (239.255.254.253:8427). Mientras escucha, abre Wireless Workbench y enciende o reinicia un emisor. Guarda los paquetes en la carpeta temporal (`descubrimiento-shure.txt`).

## Cómo sondearlos

1. Conecta los emisores a la misma red que el Mac y apunta sus IP (menú de red del emisor o Wireless Workbench).
2. Cierra Wireless Workbench.
3. Asigna en la mesa un auxiliar o grupo a cada canal de emisor y ten a mano tono o ruido rosa.
4. Lanza el sondeo con las IP de todos los emisores:

       node tools/shure-pruebas/sondear-emisor.js 192.168.0.60 192.168.0.61

5. Durante los 60 s, manda tono a cada bus, uno detrás de otro, unos segundos cada uno. Si es una mezcla estéreo, primero solo a la izquierda y luego a los dos lados.

Al terminar (o con Ctrl+C) imprime un resumen: cada mensaje recibido, cuántas veces, a qué ritmo y qué valores tenía cada campo. Guarda todos los mensajes con su hora en la carpeta temporal del sistema (`emisores-shure.txt`).

Opciones: `SEG=90` (duración), `RATE=200` (ms entre muestras), `CANALES=4`, `LOCAL=<IP del adaptador del Mac>`.

**Qué cambia en el emisor:** solo `METER_RATE` (cada cuánto manda la medición), y al terminar lo deja en 0, apagada, que es el valor de fábrica. No toca frecuencias, niveles, RF ni nombres. Si Wireless Workbench tenía otra frecuencia de medición, la volverá a poner al abrirse.

## Probar sin equipo

    node tools/shure-pruebas/emisor-falso.js &
    node tools/shure-pruebas/sondear-emisor.js 127.0.0.1

El emisor falso imita un P10T según su manual: el canal 1 recibe tono a ratos por los dos lados y el canal 2 solo por la izquierda. Su escala de nivel es la medida en un P10T real.
