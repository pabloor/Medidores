# Medidores de la mesa en el móvil

*Español · [English](README.en.md)*

Muestra en tiempo real los medidores de una mesa de mezclas digital en cualquier móvil conectado a la misma wifi. Con mesas Yamaha y con las Midas M32 / Behringer X32 también permite controlar faders, ON de canal y ganancia del previo.

## Cómo funciona

El navegador del móvil no puede hablar directamente con la mesa (usa UDP), así que un pequeño programa hace de puente:

    Mesa  --UDP/OSC o TCP-->  Ordenador o Raspberry Pi (server.js)  --WebSocket-->  Móvil(es)

El ordenador puente también sirve la página, así que en el móvil solo hay que abrir una dirección. Pueden conectarse varios móviles a la vez.

## Uso en Mac (lo normal)

1. Instala Node.js una vez: versión LTS desde https://nodejs.org.
2. Haz doble clic en **Abrir Medidores.command**. La primera vez tarda un poco más y necesita internet para descargar lo que usa la app.
   - Si macOS dice que no puede abrirlo porque es de un desarrollador no identificado: haz clic derecho sobre el archivo, elige **Abrir** y confirma. Solo hace falta la primera vez.
3. Se abre el navegador con la pantalla **Conectar con la mesa**. Elige la marca, escribe la IP si hace falta y pulsa **Conectar**.
4. Aparece un código QR: escanéalo con el móvil (en la misma wifi) para abrir la app allí.

La elección de mesa se guarda en `config.json`, así que la próxima vez conecta sola. Para cambiar de mesa, toca el texto de estado de arriba o ve a Ajustes → Cambiar de mesa. Se puede hacer desde el móvil o desde el Mac. El botón con forma de móvil (arriba, solo en el Mac) vuelve a mostrar el QR. El QR usa la dirección wifi del Mac, que es por donde llegan los móviles. En cuanto un móvil se conecta, el QR pasa a usar la dirección por la que ha llegado, que es la más fiable. Si el Mac tiene varias conexiones (wifi, cable, VPN…), la ventana del QR muestra todas sus direcciones por si hay que probar otra.

Si actualizas la app, los móviles que tengan abierta una versión anterior se recargan solos al reconectar.

Con **Retener picos** activado, cada medidor mantiene su pico más alto hasta que tocas la tira de ese canal (que también muestra su pico en dB) o pulsas el botón de flecha circular que hay junto a Medidores/Control, que borra todos los picos y saturaciones. El indicador rojo de saturación se enciende al llegar a 0 dB, igual que en la DM7 (verificado con un tono). El borrado se comparte: se aplica a la vez en todos los móviles y en el Mac. La retención de picos de la propia mesa es independiente: la DM7 no la ofrece por red, así que borrar en la mesa no borra en la app, ni al revés.

Para cerrar Medidores, cierra la ventana de la Terminal que abre el lanzador.

Al actualizar la app (sustituyendo la carpeta), basta con volver a hacer doble clic en **Abrir Medidores**: si detecta que hay una versión anterior en marcha, la cierra y arranca la nueva.

## Uso desde la Terminal (opcional)

    npm install
    node server.js                                   # abre la pantalla de conexión
    node server.js --driver yamaha --ip 192.168.1.20 # conecta directamente
    node server.js --driver sim                      # simulador
    SIM_LINECHECK=1 node server.js --driver sim      # line check simulado todo el rato (sin la variable, el simulador ya hace de técnico de escenario mientras hay un line check en marcha: da señal a la tira que toca, con fallos la primera vez)
    node tools/sincronizar-escenario.js              # al cambiar mensajes o line check: copia esos cambios a la versión de escenario
    node server.js --port 8080                       # otro puerto

## Quién puede controlar la mesa

Hay dos niveles de acceso:

- **Medición** (por defecto): quien abre la app sin clave ve los medidores, el registro, el historial, los mensajes y el line check, pero no puede mover nada en la mesa ni cambiar ajustes compartidos. No ve la pestaña Control.
- **Control**: además mueve faders, ON y ganancias, cambia de mesa y de punto de medida, configura los Shure y borra el registro y el historial.

Este mismo ordenador (la ventana de la app) siempre tiene control. Para dar control a un móvil, pulsa el botón del móvil (arriba), elige **Control** y escanea ese código: el móvil recuerda la clave. El código de **Medición** es el enlace normal, sin clave. **Generar una clave nueva** anula el código de control anterior y desconecta los móviles que lo usaban; los demás siguen midiendo.

La clave se guarda en `prefs.json` y se conserva al reiniciar, así que los códigos ya repartidos siguen valiendo. Es una protección pensada para evitar accidentes en una red local, no un sistema de seguridad: el tráfico no va cifrado. Al actualizar desde una versión sin claves, los móviles ya conectados pasan a modo medición hasta que escaneen el código de control.

## Registro del bolo y vista grande

- **Registro de saturaciones:** cada vez que un canal llega a 0 dB, se apunta con su nombre, la hora y el pico, y aparece un aviso breve en todos los móviles. Las saturaciones seguidas del mismo canal (menos de 3 segundos entre ellas) cuentan como una. El botón de la gráfica, arriba, abre el registro y muestra cuántas saturaciones no has visto todavía.
- **Historial de nivel:** en la misma ventana, una gráfica segundo a segundo, de hasta 12 horas. El Mac guarda todos los canales, así que puedes consultar cualquiera a posteriori. Con **Elegir canales** eliges cuáles ver, hasta 6 a la vez, cada uno con su color; por defecto se muestra la salida principal. Con un canal se ven su pico y su media; con varios, el pico de cada uno. Al tocar la gráfica se ven los valores de ese momento. La casilla de la lista de saturaciones permite ver solo las de los canales elegidos. Es el nivel digital de la mesa (dBFS), no el nivel de presión sonora en la sala.
- **Descargar:** el registro y el historial (de los canales elegidos) se pueden descargar como CSV. Los guarda el Mac, así que son los mismos en todos los móviles; se borran al cambiar de mesa o al cerrar la app.
- **Mover el registro:** en el ordenador, la ventana del registro es un panel flotante que se arrastra por su título y deja usar los medidores de detrás; recuerda su posición. Con **Abrir en otra ventana** se abre como ventana independiente del navegador, que puedes llevar a otra pantalla, agrandar o poner a pantalla completa. En el móvil se abre como siempre.
- **Vista grande:** en el modo Medidores, mantén pulsado un canal para verlo a pantalla completa, con su nivel en cifras grandes y su pico. Si el canal está vinculado (grupo de link o pareja estéreo de la mesa), se muestran todos los canales del grupo: apilados en vertical o en fila en horizontal. Toca para cerrar.

## Mensajes y line check (sala y escenario)

Estas dos funciones se comparten con la versión de escenario (solo lectura). Esta app hace de centro: los móviles de escenario se enlazan con ella a través del puerto 3000 del mismo ordenador. El enlace solo transporta mensajes y line check: no da acceso a los medidores de esta app ni a ningún control de la mesa.

- **Mensajes:** el botón del bocadillo, arriba, abre los mensajes. Hay mensajes rápidos ("Listo", "Cambia la pila", "Revisa el cable", "No llega señal"…), que cada móvil ve en su idioma, y texto libre, y se puede indicar un canal. Los mensajes que llegan se muestran en grande, debajo de la barra superior, hasta pulsar **Visto**; quien los envió ve quién los ha leído. En Android, el móvil vibra; en iPhone, Safari no lo permite. En Ajustes puedes poner tu nombre.
- **Line check:** en Ajustes → Line check. Antes de empezar se eligen:
  - **Las tiras:** las entradas con nombre, todas las entradas o las que marques. También se pueden añadir buses, matrices y salidas principales, por ejemplo para comprobar envíos a monitores.
  - **Los pares estéreo,** con el número de cada tira: `7-8, 13-14` en entradas o `A1-A2` en buses. Los que tiene enlazados la mesa (Yamaha, X32) se proponen solos; en DiGiCo se escriben a mano.
  - **El orden del guiado,** si no es por número: por ejemplo `1-8, 17-24, A1-A4`. Las demás tiras elegidas van después.
  - **Los umbrales** (en «Umbrales»): a partir de cuántos dB hay señal (−40), a menos de cuántos dB avisa de que suena otra tira (20), la diferencia máxima entre los lados de un par (6 dB) y tras cuántos segundos avisa de un cruce (1,5). Valen para todos los móviles y solo se cambian con control.

  - **Los emisores de IEM** (Ajustes → Emisores de IEM Shure): para cada emisor (PSM 1000 P10T, Axient Digital PSM ADTD/ADTQ), su IP y qué bus de la mesa llega a cada uno de sus canales. Cada canal tiene entrada estéreo y se elige su modo: **Mono** (un bus), **Estéreo** (un bus para L y otro para R; al elegir L, R se propone solo si la mesa tiene los buses enlazados o si los nombres lo indican, IEM L → IEM R) o, en Axient Digital PSM, **2 monos** (dos mezclas independientes, A por la entrada L y B por la R: así el ADTD lleva hasta 4 mezclas mono y el ADTQ hasta 8). Cada mezcla mono se comprueba por separado. Para no escribir IP, **Buscar** encuentra los equipos Shure en la red del adaptador elegido (emisores y receptores) y, en cada emisor, **Configurar** abre su ficha ya leída. **Añadir todos** añade de golpe todos los emisores encontrados: lee cada uno y asigna solos los canales cuyo nombre coincide con el de un bus (sin distinguir mayúsculas, tildes ni espacios: «MON 3» → «Mon 3»; en 2 monos, «MON 1 / MON 2» → A y B; en estéreo, «IEM VOZ» → «IEM VOZ L» e «IEM VOZ R»). Los canales sin coincidencia quedan marcados como «sin asignar» para completarlos con Editar. Todo esto es una nota interna de la app para el line check: no cambia el patch de la mesa, ni el de Dante, ni la configuración de los emisores. La búsqueda escucha los anuncios de los equipos Shure (multicast 239.255.254.253:8427, como Wireless Workbench; tarda unos 5 s). Si no se oye ninguno, recorre la red preguntando el modelo a cada dirección por el puerto de control (TCP 2202, solo lectura; en redes grandes como la 169.254.x.x de Dante, las 254 direcciones vecinas). El PSM 1000 solo se encuentra por su anuncio: no contesta cuando se le pregunta el modelo. Con **Leer del emisor**, el modelo, los canales, el modo y el nombre de cada canal se toman del propio emisor y quedan bloqueados: solo hay que elegir los buses, y aparecen solo los selectores que pide cada modo. Los buses que ya llegan a otra entrada salen desactivados, indicando dónde están. (Verificado con un PSM 1000; Axient Digital PSM, sin verificar.) En el line check, esos buses se comprueban también en el emisor: «IEM ✓», «No llega al emisor», «llega a otro emisor» o «al emisor solo le llega un lado». La app se conecta a cada emisor añadido (en la lista se ve «conectado» o «sin conexión») y activa su medición de entrada; al cerrarla la deja apagada, como viene de fábrica. No cambia nada más del emisor. Un emisor sin conexión se ve en el line check como «sin comprobar». Con varias redes 169.254 a la vez (mesa, Dante, Shure), la app elige sola el adaptador por el que se llega a cada emisor. Verificado con un PSM 1000 (P10T); con Axient Digital PSM (ADTD/ADTQ) se usan los mismos comandos, **sin verificar**. Con el simulador de line check, los emisores responden de prueba (al de Mon 2 no le llega la señal la primera vez).

  Hay dos modos:
  - **Guiado** (por defecto): las tiras van de una en una. Sala y escenario ven en grande la que toca ("Ahora: 5 Bombo · Siguiente: 6 Caja") con su medidor. Cuando recibe señal clara, se marca con su pico y se pasa a la siguiente. Avisa si la señal entra por otra tira del mismo grupo (posible cruce de patch o de envíos), si en las entradas suena otra a la vez (diafonía o micro abierto), si a un par estéreo solo le llega un lado (y, si la señal que falta suena en otra tira, por dónde puede estar entrando) y si los dos lados llegan con niveles distintos. Con **Comprobar izquierda y derecha de los pares por separado** (desactivada por defecto), cada par se prueba en dos pasos, primero solo la izquierda y luego solo la derecha: así se detectan los lados invertidos («entra por el otro lado: ¿izquierda y derecha invertidas?»). Hace falta poder dar señal a un solo lado. Con la opción **Si hay un cruce, seguir con el siguiente** (activada por defecto), al detectar un cruce o un lado que falta se marca y se sigue con la siguiente tira; al llegar al final, el guiado vuelve solo a las que quedaron pendientes, y esa segunda vez espera. Cuando una de ellas llega bien, queda anotado («corregido: entraba por 6 Base»). Las tiras que ya sonaban al empezar un paso (ambiente, reproducción) no cuentan como cruce, y la propia tira del paso, si ya sonaba (por ejemplo, con la señal cruzada de otra), no cuenta hasta que se calla. Desde cualquier móvil se puede volver al anterior, repetir, saltar o ir a cualquier paso con **Ir**.
  - **Libre:** cada tira se marca sola al recibir señal clara, en cualquier orden.

  En los dos, las tiras con un nivel bajo (entre −80 y −45 dB) y casi constante durante 5 segundos se marcan como posible ruido o zumbido; en un par se indica en qué lado está. Todos los móviles, de sala y de escenario, ven el mismo line check en directo. Al terminar, se indica qué no ha dado señal y qué ha cambiado respecto al line check anterior (tiras que antes tenían señal y ahora no, al revés, o con un pico distinto en más de 6 dB). **Descargar informe** baja un CSV con cada paso, su pico y sus avisos. El line check se guarda en el Mac: si la app se cierra a mitad, al volver a abrirla con la misma mesa se puede seguir donde se quedó. Se guardan los 10 últimos para comparar. Tocando una tira con avisos se abre una ventana con cada problema explicado y qué conviene revisar; desde ella se puede ir a ese paso o enviar un mensaje con el problema ya escrito. Tocando las demás se abre un mensaje sobre ellas.

## Compresión, mezclas de músicos, inalámbricos, avisos, escenas, perfiles y superficie MIDI

- **Compresión y puerta:** en los medidores de las entradas, una barra naranja baja desde arriba por el borde derecho con lo que reduce el compresor, y un punto arriba se enciende cuando la puerta está cerrando. Se ve también en el modo Control y en la mezcla. Se puede quitar en Ajustes → Compresión y puerta. Según la mesa:
  - **X32 / M32:** compresor y puerta, del mismo bloque de medidores que ya se pide (`/meters/1`). Compresor verificado con una M32 (tono fijo, umbral −40 y ratio 4: 11,5–11,8 dB frente a 12,1 en teoría), y la puerta también (rango 16: 16 dB).
  - **Yamaha:** al conectar, la app pide a la mesa su lista de medidores (`mtrinfo`) y usa los de reducción de ganancia de los canales de entrada. **Sin verificar con una mesa real:** la lista se ve con `tools/volcar-parametros.js` (al final del archivo).
  - **DiGiCo:** solo el compresor (`Dynamics/GR_meter_1`; la puerta no anuncia medidor propio). Verificado con una SD7 Quantum; solo se enseña con el compresor activado.
  - **XR / MR:** todavía no.
- **Color de las tiras:** las tiras llevan el color que tienen en la mesa (raya bajo el número y borde superior en Control) cuando la mesa lo da. Hoy solo lo da el simulador.
- **Escena actual:** arriba se ve la escena o snapshot cargado en la mesa y aparece un aviso cuando cambia. En DiGiCo (verificado con una SD7 Quantum) se ve el número y el nombre del snapshot, como en la mesa: `/Snapshots/Current_Snapshot` da su posición desde 0 y `/Snapshots/Names/?` los nombres. Sin snapshots, se ve el nombre del archivo de sesión (`/Console/Session/Filename`). En Yamaha y Midas, todavía no.
- **Mezcla por músico** (modo **Sends on Faders**): los envíos de todos los canales a un auxiliar, con el medidor de cada canal y el master del auxiliar a la derecha. Con control se elige el auxiliar arriba. En Ajustes → Mezclas de músicos (solo en el ordenador de la app) se crea un enlace para cada auxiliar, con su QR: quien lo abre solo ve y mueve su mezcla (los envíos a su auxiliar y su master), sin bloqueo de pantalla. **Quitar** invalida el enlace. Hoy funciona con DiGiCo (rutas `Aux_Send/M/send_level` y `send_on`, verificadas con una SD7 Quantum, desde el móvil de un músico) con X32/M32 (los 16 buses, `/ch/NN/mix/MM/level` y `on`; verificado con una M32; las parejas estéreo de canales y de buses se mueven juntas) y con el simulador. En DiGiCo y X32/M32 el botón de cada envío es **MUTE** (encendido = cortado), como en el resto de la app. El móvil tiene que poder llegar al ordenador por la wifi: en redes de invitados o con aislamiento de clientes el enlace no se abre.
- **Inalámbricos:** el botón de la antena (aparece al añadir receptores Shure) abre el estado de cada canal de receptor: nombre, batería (rayas y minutos que quedan), nivel de RF y la batería de las últimas horas. Si una petaca está baja, el número de su canal sale en rojo en los medidores. **Descargar historial** baja un CSV con una muestra por minuto (12 horas). Lo lee `drivers/shure-estado.js` en la misma conexión que la ganancia. La batería y el nombre son comandos publicados por Shure; la escala de la RF está calibrada contra Wireless Workbench con un ULXD4D y un AD4D.
- **Avisos** (Ajustes → Avisos): saturación repetida (segundos saturando en 10 s), canales vigilados que se quedan sin señal después de haberla tenido (hasta 12; por ejemplo, la voz o el playback), petaca baja (rayas o minutos), RF baja, y receptor o mesa sin conexión. Llegan a todos los dispositivos como una franja arriba, con sonido y vibración (se puede quitar en cada dispositivo). En la app de Mac también pueden salir como notificación del sistema aunque la ventana esté detrás. En el móvil, el navegador solo avisa con la app abierta. Los umbrales y los canales vigilados se cambian con control.
- **Perfiles de bolo** (Ajustes → Perfiles de bolo): guardan juntos la mesa (marca, IP y puertos), los receptores y emisores Shure, la selección, los pares, el orden y los umbrales del line check, los avisos y el último line check. Al cargar uno, se recupera todo, se conecta a esa mesa y el line check se puede comparar con el de la última vez en ese sitio. Se guardan en `perfiles.json`.
- **Superficie de control MIDI** (Ajustes → Superficie de control): superficies en modo Mackie Control (por ejemplo, Behringer X-Touch) conectadas al ordenador: 8 faders motorizados más el master, MUTE, cambio de banco (de 8 en 8 o de 1 en 1), nombres en las pantallas y medidores. Mueve las tiras visibles del modo Control o la mezcla abierta. Funciona en la app de Mac (y en Chrome o Edge), no en el móvil. No tiene en cuenta el bloqueo de la pantalla.

## Idioma

La app está en español, inglés, chino y ruso. Cada móvil usa por defecto el idioma del teléfono (o inglés, si no es ninguno de los cuatro), y se puede cambiar en Ajustes → Idioma o en la pantalla de conexión. Las traducciones están en `public/i18n.js`.

## Mesas soportadas ahora

| Driver | Modelos | Conexión | Fiabilidad |
|---|---|---|---|
| `x32` | Behringer X32, Midas M32 | UDP 10023, se detecta sola | Protocolo bien documentado |
| `xair` | Behringer XR12/16/18, Midas MR12/18 | UDP 10024, se detecta sola | Protocolo bien documentado |
| `yamaha` | TF1/3/5, TF-Rack, DM3, DM7, CL1/3/5, QL1/5, Rivage PM | TCP 49280, hay que dar la IP | Protocolo oficial de Yamaha, detalles de la comunidad |
| `digico` | SD, Quantum, S21/S31 | UDP, hay que dar la IP | **Experimental** |

**Estado de las pruebas:** el driver de Yamaha está verificado con una mesa real (DM7 Compact, firmware V1.73): medidores, faders, ON, ganancias, links y parejas estéreo. El de X32/M32 está verificado con una Midas M32 (firmware 4.13): medidores, nombres, faders, MUTE, ganancias, DCA, parejas estéreo y compresor. El de DiGiCo, con una SD7 Quantum. Los demás (XR/MR) solo se han probado con emuladores. Para comprobar el reparto de canales: Ajustes → "Mostrar valores en bruto", mete señal en un canal concreto y mira qué índice se mueve.

### Behringer / Midas

`npm start` las busca solas. Si no aparece, usa `node server.js --ip 192.168.1.20`. Si algo no cuadra, se corrige en `drivers/behringer.js` (campos `start` y `count` de cada grupo). En las XR12/XR16 el número de canales puede diferir.

### Yamaha

    node server.js --driver yamaha --ip 192.168.1.20

La IP de la mesa aparece en su pantalla de configuración de red. El driver pregunta el modelo, pide los medidores de cada grupo y muestra solo los que la mesa acepta. El número de canales sale de los datos que envía la mesa.

- **TF, DM3 y DM7:** canales, retornos, Mix, Matrix y Stereo. Por defecto, los canales se miden antes del HPF (Pre HPF) y las salidas después del fader (Post ON). El punto de medida de los canales se cambia en Ajustes → Punto de medida de los canales (Pre HPF, Pre fader o Post ON). Se guarda en `prefs.json` y vale para todos los móviles.
- **CL/QL y Rivage PM:** según la documentación de la comunidad, solo hay medidores de Mix y Matrix por este protocolo. El driver intenta pedir también los canales y, si la mesa los rechaza, los oculta.
- La DM7 usa una escala de medidores distinta. La tabla de conversión (`drivers/yamaha-dm7-meter.json`) procede del módulo yamaha-rcp de Bitfocus Companion, con licencia MIT.

### Grupos DCA / VCA (todas las mesas con control)

En el modo Control aparece una capa más, **DCA** (Yamaha y Midas) o **VCA** (DiGiCo), con fader y ON de cada grupo y sus nombres. Solo aparece si la mesa tiene esos grupos.

- **Midas M32 / Behringer X32:** los 8 DCA (`/dca/N/fader`, `/dca/N/on`, `/dca/N/config/name`, según el código de referencia de la comunidad).
- **Yamaha:** los DCA se leen como los Mix (`MIXER:Current/DCA/Fader/Level` y `/On`, nombres en `MIXER:Current/DCA/Label/Name`). Esos nombres de parámetro no se han podido verificar con una mesa real: si tu mesa no los reconoce, la capa simplemente no aparece y todo lo demás funciona igual que antes.
- **DiGiCo:** los grupos de control (`/Control_Groups/N`).

### Control de la mesa (Yamaha y Midas M32 / Behringer X32)

**Midas M32 y Behringer X32:** fader, ON y ganancia del previo de los 32 canales, los 16 buses, las 6 matrices y el Main (Stereo). La app lee el estado de la mesa al conectar y se entera de los cambios que se hacen en ella; los canales enlazados como pareja estéreo se mueven juntos. La ganancia es la del previo (de −12 a +60 dB, en pasos de 0,5 dB) que usa cada canal según su fuente y el enrutado de entradas; en los canales cuya fuente no tiene previo en la mesa (USB, tarjeta) no aparece. Las MR12 / MR18 (X-Air) siguen siendo solo de medición.

Los mapas de direcciones vienen de la documentación no oficial del protocolo, y no se han podido probar con una consola real. **Antes de usarlo en un directo**, con el sistema bajado: compara la ganancia que muestra la app con la de la mesa en varios canales (si no coinciden, el mapa de previos no es el de tu mesa: no muevas la ganancia); mueve un fader y un ON y comprueba que cambian en la mesa; y mueve uno en la mesa y comprueba que cambia en la app.

**Yamaha:**

Con una Yamaha conectada aparece arriba el selector **Medidores / Control**. En Control, cada canal tiene su medidor, la ganancia del previo, el botón ON (en X32/M32 y DiGiCo, MUTE: encendido = cortado, como en la mesa) y el fader hacia el Stereo, con una escala en dB junto al fader (de +10 a −∞, con el 0 destacado) y su valor exacto debajo. Si el fader es bajo, la escala muestra solo las marcas que caben. A la derecha quedan fijos los faders del Stereo: A y B en la DM7, uno solo en las demás.

**Capas:** abajo, en el modo Control, eliges qué ver:

- **Canales, Mix y Matrices:** en los Mix y las matrices hay fader, ON y medidor, sin ganancia porque no tienen previo. Verificado que la DM7C ofrece por red el fader y el ON de sus 48 Mix y 12 matrices.
- **Custom:** tu propia capa. Con el lápiz eliges las tiras que quieres ver, de cualquier grupo (canales, Mix, matrices o Stereo), en el orden en que las toques. Cada tira lleva arriba el color de su grupo.
- **Stereo A/B:** el botón de la derecha oculta o muestra los faders del Stereo, para ganar espacio. Si metes un Stereo en la capa Custom, aparece allí en lugar de a la derecha.

La capa elegida, la capa Custom y si se ve el Stereo se guardan en cada móvil.

Medidas de seguridad:

- **El control arranca bloqueado.** Toca el candado para desbloquearlo. Por defecto se vuelve a bloquear tras 2 minutos sin tocarlo (Ajustes → Bloqueo automático).
- **Los faders se mueven arrastrando, no tocando.** El movimiento es relativo, así que el fader nunca salta al punto donde pones el dedo. Tiene un retén en 0 dB, y al deslizar en horizontal la lista se desplaza sin mover faders.
- **Límite de fader:** por defecto, 0 dB (Ajustes → Límite de fader). Si un fader ya estaba más alto en la mesa, se puede bajar pero no subir más.
- **Ganancia a pasos de 1 dB.** Mantener pulsado + o − repite el paso.

La mesa y la app se sincronizan en ambos sentidos: lo que se toca en la mesa aparece en la app, y lo que se toca en un móvil aparece en los demás.

Qué se controla en cada modelo:

| Modelo | Fader y ON | Ganancia del previo |
|---|---|---|
| DM7 | Sí | Sí, −6 a +66 dB |
| DM3 | Sí | Sí, 0 a +64 dB |
| CL / QL / Rivage | Sí | Sí, −6 a +66 dB |
| TF | Sí | No documentada: no aparece |

Notas:

- En DM7, CL, QL y Rivage **la ganancia pertenece al puerto de entrada, no al canal.** Si ese previo lo usan otros canales, o un stagebox compartido con otra mesa (por ejemplo, la de monitores), el cambio les afecta a todos.
- Si el canal no está asignado a un previo con ganancia (por ejemplo, una entrada digital), aparece "—".
- **Canales vinculados (link y estéreo):** la app lee los grupos de link de la mesa. Si un grupo vincula la ganancia, al cambiarla en un canal se aplica el mismo cambio en dB al resto del grupo, conservando sus diferencias, como hace la mesa. El fader y el ON de los canales vinculados los propaga la propia mesa. Los vínculos se releen cada 5 segundos, así que los cambios hechos en la mesa se detectan sin reconectar. Cada tira vinculada muestra su grupo (por ejemplo, L12). Los canales emparejados en estéreo (parámetro InCh/Role de la mesa) también se respetan y llevan la etiqueta ST. Verificado con una DM7C V1.73; en otros modelos puede no estar disponible.
- La DM7 devuelve la ganancia en dB enteros en unos canales y en centésimas de dB en otros, según el previo. La app detecta la unidad de cada canal y siempre muestra dB enteros.
- De momento solo se controlan los canales de entrada mono y el Stereo. Las entradas estéreo de TF y DM3 y los Mix no están incluidos.
- El Rx Gain de Dante y la ganancia digital no están disponibles: la DM7C (V1.73) no los ofrece por su protocolo de red.
- El control está verificado con una DM7 Compact. En otros modelos, pruébalo primero con la mesa sin público.

### Receptores inalámbricos Shure

En los canales de la mesa que no tienen previo (por ejemplo, los que llegan por Dante desde un receptor inalámbrico), la app puede controlar la ganancia del propio receptor. Funciona con receptores Shure Axient Digital (AD4D, AD4Q), y el mismo comando existe en ULX-D, QLX-D y SLX-D.

1. En la app: Ajustes → Receptores Shure. Escribe la IP del receptor e indica a qué canal de la mesa va cada canal del receptor (por ejemplo, 1 → 25 y 2 → 26). Pulsa **Añadir receptor**.
   - Si una entrada del receptor llega a **varios canales de la mesa** (por ejemplo, uno para sala y otro para monitores), escríbelos separados por comas: `25, 60`. Todos muestran y cambian la misma ganancia.
   - El selector **Adaptador de red** permite elegir por qué cable o wifi del ordenador se conecta con el receptor (útil con varios adaptadores, por ejemplo uno para Dante). Con «Automático» decide el sistema. Si el adaptador elegido no está disponible, el receptor queda sin conexión en lugar de usar otro camino.
2. En esos canales, la ganancia aparece con la etiqueta **SHURE** y se ajusta con − y +, de −18 a +42 dB en pasos de 1 dB.

Detalles:

- **Solo se aplica en canales sin HA.** Si el canal tiene previo, la app muestra y controla el HA de la mesa, y no deja asignarle un receptor.
- **Sincronización:** el receptor avisa de los cambios hechos en su panel o en Wireless Workbench, así que la app siempre muestra el valor real.
- **Sin conexión:** si no hay conexión con el receptor, se muestra "—" y un punto rojo en Ajustes. La app reconecta sola.
- **Red:** el ordenador puente tiene que poder llegar a la IP del receptor. Si el receptor está en una red distinta a la del router de la mesa, conecta el Mac a las dos redes (wifi al router de la mesa y cable a la red del receptor), comprobando que las dos redes usan rangos de IP distintos.
- **Configuración:** se guarda en `shure.json` en la carpeta de la app.
- **Protocolo:** es el publicado por Shure (TCP, puerto 2202). La integración se ha probado con un emulador.

### DiGiCo (Quantum y SD)

Con una **Quantum** (probado con una `SD7Q-Q1`, conjunto de comandos `iPad_q1`) la app muestra los **medidores de los canales de entrada** y permite **controlar fader, ON y ganancia del previo** (de 0,5 en 0,5 dB). Los medidores se piden con `/Meters/request`, tal como los pide la app oficial de DiGiCo (descubierto capturando su tráfico). Limitaciones:

- **La mesa solo acepta un dispositivo de tipo iPad a la vez.** Si el técnico está usando la app oficial de DiGiCo en un iPad, esta app no podrá conectarse, y viceversa.
- **La escala de los medidores no está calibrada.** El valor que envía la mesa se interpreta como −dB; compáralo con el medidor de la mesa.
- Además de los 48 canales de entrada se ven y se controlan (fader y ON) las **salidas**: las auxiliares y los grupos juntos, como «Buses» (A1–A6 y G1–G6 en una Quantum), y las **matrices** de salida. En las DiGiCo el master es un grupo, así que no hay un «Main» aparte. Los medidores de las salidas se piden igual que los de los canales (según la tabla de comandos de la comunidad; sin verificar con una mesa real). La ganancia solo existe en las entradas: la del previo analógico (`analog_gain`) o, en las entradas sin previo (Dante, MADI, AES…), el **trim** digital (−40 a +40 dB, se ve «TRIM» junto al valor). La mesa no dice qué entradas tienen previo: en automático se usa el trim si el nombre del socket es digital (p. ej. «4:Dante 1») o si el previo está a 0 sin phantom. En la configuración de la mesa se puede forzar «Siempre el previo» o «Siempre el trim». Los **grupos de control (VCA)** de la mesa (12 en una Quantum) salen como una capa «VCA» en Control, con fader y ON.
- El control de las salidas no se ha probado con una mesa real: antes de usarlo en un directo, con el sistema bajado, comprueba fader, ON (que no esté invertido) y, en las entradas, la ganancia.

Configuración en la mesa:

1. Setup → External Control → activa External Control.
2. Añade un dispositivo de tipo **DiGiCo Pad** con la IP del ordenador puente. Configura el envío (Send) al puerto 9000 y la recepción (Receive) al 8000.
3. Carga el conjunto de comandos de iPad en la mesa. Sin él, la mesa no responde y no da ningún error.

**Si no conecta:** en la ventana de conexión, el selector **Adaptador de red** fija por qué cable o wifi del ordenador se habla con la mesa (la IP de destino que pongas en External Control en la mesa debe ser la de ese adaptador), y el estado muestra la red en uso. Con la app abierta, la página `http://localhost:3000/diagnostico` (solo desde el propio ordenador) muestra qué ha enviado la app, qué ha llegado de la mesa y desde qué IP, la dirección de este ordenador para llegar a la mesa y las causas más probables si no llega nada.

Arranque:

    node server.js --driver digico --ip 192.168.1.20 --sniff

Si usaste otros puertos en la mesa, añade `--send-port` y `--listen-port`. Con `--sniff`, la Terminal muestra cada mensaje nuevo que envía la mesa. Si no funciona a la primera, copia esa salida: sirve para ajustar el driver a tu modelo.

## Probar sin mesa

- `npm run sim`: mesa simulada con niveles de un concierto.
- Emuladores del protocolo de red real, para probar cada driver. Arranca uno en una terminal y el servidor en otra:
  - `node tools/mesa-falsa.js` (o `--xair`) → `node server.js --ip 127.0.0.1`
  - `node tools/yamaha-falsa.js --modelo DM7` (o `TF5`, `CL5`) → conectar a Yamaha con IP 127.0.0.1. Acepta el control y cada 6 s mueve el fader del canal 1, como si alguien lo tocara en la mesa.
  - `node tools/shure-falsa.js` → en Ajustes, añade el receptor 127.0.0.1 con canal 1 → 25 y canal 2 → 26 (la Yamaha falsa no tiene HA en esos canales). Cada 8 s cambia la ganancia del canal 2, como si alguien la tocara en el receptor.
  - `node tools/digico-falsa.js` → `node server.js --driver digico --ip 127.0.0.1`

## Problemas frecuentes

- **No encuentra la mesa:** comprueba que el ordenador puente esté en la misma red que la mesa. Prueba con `--ip`. Algunos routers bloquean los mensajes de difusión (broadcast).
- **Encuentra la mesa pero no llegan medidores:** el cortafuegos del ordenador puede bloquear UDP entrante. En Windows, permite Node.js en redes privadas.
- **El móvil no abre la página:** muchas redes de invitados tienen "aislamiento de clientes" y no dejan que los dispositivos se vean entre sí. Usa la red principal o el wifi del propio router de la mesa.
- **XR18/MR18 en modo punto de acceso:** conecta el ordenador puente y el móvil al wifi de la propia mesa.
- **La pantalla se apaga:** el bloqueo de pantalla solo se puede evitar desde la página con https; ajusta el tiempo de pantalla del móvil.

## Diagnóstico de una mesa Yamaha

**Diagnóstico Yamaha.command** (o `node tools/volcar-parametros.js IP`) pide a la mesa la lista de todos sus parámetros, los valores actuales de los vínculos y de cada parámetro de los canales de entrada, y prueba una serie de direcciones de ganancia no declaradas. Lo guarda todo en `parametros-<modelo>.txt`. Es de solo lectura y sirve para adaptar la app a un modelo nuevo o a un firmware nuevo.

## Añadir más marcas

Cada marca es un archivo en `drivers/` que emite estos eventos:

- `status` → `{ state: 'searching'|'connecting'|'connected'|'lost'|'error', detail, key, p }`. `detail` es el texto en español; `key` y `p` son el código del mensaje y sus datos, para que cada móvil lo muestre en su idioma (ver `public/i18n.js`)
- `layout` → `{ mixer: { name, model, ip }, groups: [{ id, name, strips: [{ num, name }] }] }` (el grupo con `id: 'main'` se fija a la derecha)
- `levels` → un array por grupo con los niveles en dBFS (-90 = silencio)
- `raw` → opcional, valores sin procesar para depurar

Y se registra en `drivers/index.js`.

Ya hechas: Yamaha y DiGiCo (arriba). Candidatas, según lo que se sabe de sus protocolos:

- **Behringer Wing:** protocolo propio documentado con medidores; es más complejo que el de la X32.
- **Soundcraft Ui12/16/24:** usan WebSocket; la comunidad ha descifrado el protocolo, incluidos los vúmetros.
- **PreSonus StudioLive Serie III:** protocolo UCNet descifrado por la comunidad, con medidores.
- **Allen & Heath, Midas Pro/HD96, Mackie DL:** por investigar. Sus protocolos públicos suelen estar pensados para control (faders, mutes) y en muchos casos no incluyen medidores.
