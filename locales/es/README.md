<p align="center">
          <a href="https://marketplace.visualstudio.com/items?itemName=ZooCodeOrganization.zoo-code"><img src="https://img.shields.io/badge/VS_Code_Marketplace-007ACC?style=flat&logo=visualstudiocode&logoColor=white" alt="VS Code Marketplace"></a>
          <a href="https://x.com/ZooCodeDev"><img src="https://img.shields.io/badge/ZooCode-000000?style=flat&logo=x&logoColor=white" alt="X"></a>
          <a href="https://discord.gg/VxfP4Vx3gX"><img src="https://img.shields.io/badge/Join%20Discord-5865F2?style=flat&logo=discord&logoColor=white" alt="Join Discord"></a>
          <a href="https://www.reddit.com/r/ZooCode/"><img src="https://img.shields.io/badge/Join%20r%2FZooCode-FF4500?style=flat&logo=reddit&logoColor=white" alt="Join r/ZooCode"></a>
          <a href="https://github.com/Zoo-Code-Org/Zoo-Code/issues"><img src="https://img.shields.io/badge/GitHub-Issues-181717?style=flat&logo=github&logoColor=white" alt="GitHub Issues"></a>
        </p>
        <p align="center">
          <em>Obtén ayuda rápido → <a href="https://discord.gg/VxfP4Vx3gX">Únete a Discord</a> • ¿Prefieres algo asíncrono? → <a href="https://www.reddit.com/r/ZooCode/">Únete a r/ZooCode</a></em>
        </p>

        # Zoo Code

        > Tu equipo de desarrollo con IA, directamente en tu editor

        ## Somos Zoo Code

> Zoo Code continúa el desarrollo de este proyecto después de que el equipo
> de Roo detuviera el desarrollo activo de Roo Code para centrarse en
> [Roomote](https://roomote.dev/). Gracias al equipo de Roo por todo lo que
> construyeron.
>
> El equipo principal está formado por desarrolladores que ya habían
> contribuido a Roo y se preocupan profundamente por este plugin. Seguiremos
> actualizando modelos, corrigiendo errores y lanzando funciones, y tenemos
> previsto escuchar de cerca a la comunidad que hizo este plugin tan
> especial. Únete a nosotros en
> [Discord](https://discord.gg/VxfP4Vx3gX),
> [Reddit](https://www.reddit.com/r/ZooCode), o
> [abre un PR o issue](https://github.com/Zoo-Code-Org/Zoo-Code).
>
> _-Zoo Code Team_

## Migración de Roo Code a Zoo Code

Puedes encontrar una guía rápida para pasar de Roo Code a Zoo Code en la [guía de migración Roo→Zoo](https://docs.zoocode.dev/roo-to-zoo-migration). Queremos ayudar a los usuarios durante la transición, y para eso tenemos nuestro [Reddit](https://www.reddit.com/r/ZooCode) y [Discord](https://discord.gg/VxfP4Vx3gX). Si tienes problemas o alguna pregunta, entra y pregúntanos.

## Lo que Zoo Code ha añadido desde Roo Code

Zoo Code parte de los cimientos creados por Roo Code y continúa ampliándolos con:

- **Inteligencia de código base con Semble** — búsqueda semántica de código rápida y bajo demanda, con configuración automática y sin un flujo de indexación independiente.
- **Flujos de Orchestrator más sólidos** — delegación más segura, coordinación de tareas en paralelo, recuperación fiable de tareas principales y secundarias, y mejor aislamiento entre subtareas y perfiles de proveedor.
- **Ejecuciones autónomas más largas con Destructive Command Guard (DCG)** — bloquea automáticamente los comandos peligrosos mientras el trabajo de confianza continúa sin solicitudes de aprobación repetidas.
- **Los modelos más recientes** — compatibilidad continua con nuevas familias de modelos Claude, GPT, Gemini, Kimi, GLM, Grok, MiniMax y muchas más.
- **Más formas de conectarse** — proveedores nuevos y ampliados, como Zoo Gateway, Moonshot, Kimi Code, Kenari, Friendli, OpenCode Go y muchos más.
- **Flujos de terminal y edición más fiables** — correcciones para la finalización prematura del terminal, las condiciones de carrera del estado de las tareas, la gestión del contexto, la edición de diff y el uso de herramientas específicas de cada proveedor.
- **Más control sobre tu espacio de trabajo** — gestión de reglas, restricciones de MCP por modo, controles de rutas multirraíz, opciones de razonamiento de modelos y acciones para revisar los cambios al completar una tarea.

## Novedades de Zoo Code v3.106.0

- 🤖 Nuevos modelos: Claude Opus 5.6 y Sonnet 5.6 ahora en Amazon Bedrock y Vertex AI, GPT-6 Cyber en OpenAI Native, Kimi K3.1 Pro y K3.2 Flash, MiMo V2.6 con un modelo de código Qwen por defecto, 17 nuevos modelos en el catálogo de OpenCode Go, dos vistas previas de Mistral 5 y GLM-5.3-FlashX-Legal.
- 🎛️ Zoo Pass: un plan mensual, uso ilimitado de los modelos incluidos. Inicia sesión con Zoo Code para usarlo. Cancelar una tarea ahora detiene sus solicitudes, Zoo Pass ejecuta una solicitud a la vez y tu modelo guardado permanece seleccionado.. Inicia sesión con Zoo Code para usarlo. Cancelar una tarea ahora detiene sus solicitudes, Zoo Pass ejecuta una solicitud a la vez y tu modelo guardado permanece seleccionado. https://www.zoocode.dev/dashboard/zoo-pass
- 🧩 También en esta versión: Zoo Code muestra al modelo todas las raíces de workspace abiertas, una New Task justo después de detener mantiene el chat vacío y el servicio de Zoo Pass mantiene ordenadas las solicitudes en cola.
- 🛡️ Seguridad y errores honestos: el almacenamiento de tareas, apply_patch, la indexación de código, las reglas de proyecto y los workspaces con enlaces simbólicos resisten los escapes de rutas, el formato XLSX permanece dentro de límites definidos, las credenciales en línea de Vertex se limitan a cuentas de servicio, las paradas por filtro de contenido muestran su causa y la telemetría solo se activa con tu consentimiento.

## ¿Qué puede hacer Zoo Code por TI?

- Generar código a partir de descripciones en lenguaje natural
- Adaptarse con Modos: Código, Arquitecto, Pregunta, Depuración y Modos Personalizados
- Refactorizar y depurar código existente
- Escribir y actualizar documentación
- Responder preguntas sobre tu base de código
- Automatizar tareas repetitivas
- Utilizar servidores MCP

## Modos

Zoo Code se adapta a tu forma de trabajar, no al revés:

- Modo Código: codificación diaria, ediciones y operaciones de archivos
- Modo Arquitecto: planificar sistemas, especificaciones y migraciones
- Modo Pregunta: respuestas rápidas, explicaciones y documentos
- Modo Depuración: rastrear problemas, agregar registros, aislar causas raíz
- Modos Personalizados: crea modos especializados para tu equipo o flujo de trabajo

Más info: [Usar Modos](https://docs.zoocode.dev/basic-usage/using-modes) • [Modos Personalizados](https://docs.zoocode.dev/advanced-usage/custom-modes)

## Recursos

- **[Documentación](https://docs.zoocode.dev):** La guía oficial para instalar, configurar y dominar Zoo Code.
- **[Servidor de Discord](https://discord.gg/VxfP4Vx3gX):** Únete a la comunidad para obtener ayuda y discutir en tiempo real.
- **[Comunidad de Reddit](https://www.reddit.com/r/ZooCode):** Comparte tus experiencias y ve lo que otros están construyendo.
- **[Incidencias de GitHub](https://github.com/Zoo-Code-Org/Zoo-Code/issues):** Reporta errores y sigue el desarrollo.
- **[Solicitudes de funcionalidades](https://github.com/Zoo-Code-Org/Zoo-Code/discussions/categories/feature-requests?discussions_q=is%3Aopen+category%3A%22Feature+Requests%22+sort%3Atop):** ¿Tienes una idea? Compártela con los desarrolladores.

---

## Configuración y desarrollo local

1. **Clona** el repositorio:

```sh
git clone https://github.com/Zoo-Code-Org/Zoo-Code.git
```

2. **Instala las dependencias**:

```sh
pnpm install
```

3. **Ejecuta la extensión**:

Hay varias formas de ejecutar la extensión Zoo Code:

### Modo de desarrollo (F5)

Para el desarrollo activo, utiliza la depuración integrada de VSCode:

Presiona `F5` (o ve a **Ejecutar** → **Iniciar depuración**) en VSCode. Esto abrirá una nueva ventana de VSCode con la extensión Zoo Code en ejecución.

- Cuando termine la compilación de la vista web, ejecuta **Developer: Reload Webviews** para ver los cambios.
- Los cambios en la extensión principal también se recargarán automáticamente.

### Instalación automatizada de VSIX

Para construir e instalar la extensión como un paquete VSIX directamente en VSCode:

```sh
pnpm install:vsix [-y] [--editor=<command>]
```

Este comando hará lo siguiente:

- Preguntará qué comando de editor usar (code/cursor/code-insiders) - por defecto es 'code'
- Desinstalará cualquier versión existente de la extensión.
- Construirá el último paquete VSIX.
- Instalará el VSIX recién construido.
- Te pedirá que reinicies VS Code para que los cambios surtan efecto.

Opciones:

- `-y`: Omitir todas las confirmaciones y usar los valores predeterminados
- `--editor=<command>`: Especifica el comando del editor (p. ej., `--editor=cursor` o `--editor=code-insiders`)

### Instalación manual de VSIX

Si prefieres instalar el paquete VSIX manualmente:

1.  Primero, construye el paquete VSIX:
    ```sh
    pnpm vsix
    ```
2.  Se generará un archivo `.vsix` en el directorio `bin/` (p. ej., `bin/zoo-code-<version>.vsix`).
3.  Instálalo manualmente usando la CLI de VSCode:
    ```sh
    code --install-extension bin/zoo-code-<version>.vsix
    ```

---

Usamos [changesets](https://github.com/changesets/changesets) para el versionado y la publicación. Consulta nuestro `CHANGELOG.md` para ver las notas de la versión.

---

## Aviso legal

**Ten en cuenta** que Zoo Code, Inc **no** hace ninguna representación o garantía con respecto a cualquier código, modelo u otras herramientas proporcionadas o puestas a disposición en relación con Zoo Code, cualquier herramienta de terceros asociada, o cualquier resultado. Asumes **todos los riesgos** asociados con el uso de dichas herramientas o resultados; tales herramientas se proporcionan "**TAL CUAL**" y "**SEGÚN DISPONIBILIDAD**". Dichos riesgos pueden incluir, sin limitación, infracciones de propiedad intelectual, vulnerabilidades o ataques cibernéticos, sesgo, imprecisiones, errores, defectos, virus, tiempo de inactividad, pérdida o daño de propiedad y/o lesiones personales. Eres el único responsable de tu uso de dichas herramientas o resultados (incluidas, entre otras, la legalidad, idoneidad y resultados de los mismos).

---

## Contribuciones

¡Amamos las contribuciones de la comunidad! Comienza leyendo nuestro [CONTRIBUTING.md](CONTRIBUTING.md).

---

## Licencia

[Apache 2.0 © 2025 Zoo Code Org](../../LICENSE)

---

**¡Disfruta Zoo Code!** Tanto si lo llevas con la correa corta como si lo dejas deambular de forma autónoma, estamos deseando ver lo que construyes. Si tienes preguntas o ideas de funciones, abre una [issue](https://github.com/Zoo-Code-Org/Zoo-Code/issues) o inicia una [discussion](https://github.com/Zoo-Code-Org/Zoo-Code/discussions). ¡Feliz código!
