# Hub familiar (intercambio y Jeopardy)

Cada quien se registra con su nombre y una contraseña de 4 números, escribe su lista de deseos
y, cuando el organizador hace el sorteo, ve en su cuenta a quién le toca regalar.

## Probar en la compu

    node local.mjs      # http://localhost:3000, clave de organizador: prueba-local
    node --test test.mjs

## Publicar en intercambio.baezjimenez.com

1. Entra a la consola de AWS (la misma cuenta de tu página) y abre **CloudShell** en la región N. Virginia (us-east-1).
2. Menú **Actions → Upload file** y sube `intercambio.zip`.
3. Ejecuta:

       unzip -o intercambio.zip -d intercambio && bash intercambio/deploy.sh

4. Escribe la clave de organizador que quieras y espera a que diga `Listo`.

Para publicar un cambio: genera el zip de nuevo y repite (te vuelve a pedir la clave).

## Uso

1. Comparte la dirección con la familia. Cada quien se registra.
2. Entra en **Organizador**, revisa la lista y quita lo que sobre.
3. Presiona **Hacer sorteo**.

## Jeopardy familiar

Vive en la misma dirección. Los jugadores usan su cuenta del intercambio.

1. **Organizador → Abrir panel del juego → Equipos y jugadores**: crea los equipos. Cada quien también puede elegir el suyo desde su celular.
2. **Editar preguntas**: de 1 a 8 categorías y de 1 a 8 filas; el valor de cada fila es el valor base × el número de fila. Al guardar, el tablero se reinicia. El juego de ejemplo trae una categoría de la familia para que la cambies.
3. El organizador (en la compu o proyectado en la tele) elige una casilla, lee la pregunta y presiona **Abrir timbre**. Gana el primer timbre de los celulares y el organizador marca ✔ o ✘. Si falla, ese equipo queda fuera de la pregunta y el timbre se reabre para los demás.
4. Opciones: restar puntos al fallar (en el editor), ajustar puntos a mano (±) y **Reiniciar partida**.

Los celulares consultan el estado cada 2 segundos, sin costo extra relevante.

## Borrar todo al terminar

    aws cloudformation delete-stack --stack-name intercambio --region us-east-1
