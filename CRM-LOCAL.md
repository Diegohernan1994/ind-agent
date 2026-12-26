# CRM y agentes de IND

## Pruebas en el proyecto Astro

Ejecutar desde `ind-astro` con las dependencias del proyecto y Node 24.

| Comando | Qué hace |
| --- | --- |
| `npm run check` | Revisa los tipos de Astro y los scripts. |
| `npm test` | Compila en un directorio temporal y prueba las funciones contra D1 local. |
| `npm run test:browser` | Comprueba CRM, escritorio y mascota con Chrome instalado. Usa datos de prueba y respuestas de IA simuladas. |
| `npm run preview:crm` | Abre un servidor de prueba en la dirección local que muestra la consola. La base es temporal y se descarta al detenerlo. |

Windows puede impedir que Vite renombre su caché o que Astro limpie `dist`. La vista previa del CRM y las pruebas usan una compilación nueva bajo la carpeta temporal del sistema. El comando de publicación `npm run build` sigue usando `dist` y requiere que se puedan reemplazar los archivos de esa carpeta.

## Alcance de la demo

- La demo conserva el acceso sin iniciar sesión. Con ese modo activo, una visita sin identidad puede abrir la administración o elegir un escritorio. Usar datos ficticios.
- Para trabajar con identidades, la aplicación admite `REQUIRE_LOGIN=1` en Pages Functions. Comprobar previamente en un entorno de prueba el acceso del administrador y la vinculación de cada cuenta de ventas. La variable se lee en el servidor.
- Los cuatro enlaces históricos se conservan. Para los vendedores nuevos, copiar la dirección que genera el CRM desde el panel de ventas. La dirección identifica el escritorio y los permisos dependen de la sesión.
- El panel de un vendedor comparte el chat con administración. Al reasignar o eliminar una ficha, se archiva la conversación activa completa del vendedor anterior para evitar reutilizar referencias del cliente. El administrador puede consultar los 150 últimos mensajes archivados desde el panel.
- Los cambios que propone la IA de ventas requieren la confirmación de quien los pidió dentro de 15 minutos. Abrir un borrador lanza la aplicación de correo o SMS y el envío queda a cargo de la persona.
- En **Memoria y privacidad** el administrador decide qué comparte con el equipo, el vendedor asignado o el cliente. Los recuerdos internos permanecen fuera del contexto del cliente salvo que se compartan expresamente.
- La mascota agrega la consulta a la ficha vinculada si coincide el correo de la sesión y el cliente no eligió un nuevo proyecto. Las consultas de invitados no se unen a una cuenta por coincidencia de correo.
- Los umbrales acumulados del presupuesto diario de IA son 75 % para el canal público, 90 % para ventas y 100 % para administración. El control se aplica antes de pedir una respuesta. El uso de tokens se actualiza cuando responde el proveedor.

## Datos de Cloudflare D1

`crm-d1-schema.sql` define la base inicial para instalaciones nuevas. En una base existente, las funciones comprueban el esquema y agregan las columnas que faltan al usar cada módulo. Antes de desplegar, conviene respaldar D1 y ensayar la actualización con una copia de los datos.

- Las asignaciones anteriores se vinculan cuando el nombre coincide exactamente con un único vendedor de la empresa. Administración debe revisar las fichas sin coincidencia inequívoca y elegir su responsable.
- Las tareas abiertas vinculadas siguen al responsable de la ficha. Los cambios de nombre conservan el identificador y las asignaciones.
- Los recuerdos anteriores de administración pasan a privados. Los de la mascota y ventas se clasifican por su origen. Los reportes anteriores sin identificador estable de autor quedan visibles para administración.
- Las pruebas locales no escriben en D1 remota ni envían correos, SMS o webhooks.
