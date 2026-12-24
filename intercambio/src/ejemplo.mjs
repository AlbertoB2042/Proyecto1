// Juego de ejemplo. El organizador lo cambia por completo desde el editor.
// Cada categoría tiene el mismo número de pistas; el valor sale de la fila (1.ª = 1 × valor base, 2.ª = 2 × ...).
const clue = (q, a) => ({ q, a });

export const SAMPLE_BOARD = {
  step: 100,
  penalty: false,
  categories: [
    {
      name: 'Nuestra familia (edítame)',
      clues: [
        clue('EJEMPLO: ¿En qué ciudad nació la abuela?', 'Cambia esta pregunta en el editor'),
        clue('EJEMPLO: ¿Cómo le decían de niño al tío más bromista?', 'Cambia esta pregunta en el editor'),
        clue('EJEMPLO: ¿En qué año se casaron los abuelos?', 'Cambia esta pregunta en el editor'),
        clue('EJEMPLO: ¿Cuál es el platillo que nadie cocina como la mamá?', 'Cambia esta pregunta en el editor'),
        clue('EJEMPLO: ¿Cuál fue el mejor viaje que ha hecho la familia?', 'Cambia esta pregunta en el editor'),
      ],
    },
    {
      name: 'México: lugares',
      clues: [
        clue('Es la capital de México.', '¿Qué es la Ciudad de México?'),
        clue('Este estado del sureste tiene playas famosas como Cancún y Tulum.', '¿Qué es Quintana Roo?'),
        clue('Este volcán activo, "Don Goyo", se ve desde Puebla y la Ciudad de México.', '¿Qué es el Popocatépetl?'),
        clue('Este pueblo de Jalisco le da nombre a la bebida más famosa del país.', '¿Qué es Tequila?'),
        clue('Por este sistema de cañones de Chihuahua pasa el tren Chepe.', '¿Qué son las Barrancas del Cobre?'),
      ],
    },
    {
      name: 'México: comida y fiestas',
      clues: [
        clue('En esta fiesta se ponen ofrendas con flor de cempasúchil y pan de muerto.', '¿Qué es el Día de Muertos?'),
        clue('Salsa espesa de chile, típica de Puebla y Oaxaca, que se sirve con pollo o guajolote.', '¿Qué es el mole?'),
        clue('De esta planta se saca el tequila.', '¿Qué es el agave (azul)?'),
        clue('Es el número de posadas que se celebran del 16 al 24 de diciembre.', '¿Qué es nueve?'),
        clue('El 16 de septiembre se recuerda el Grito de Independencia, que dio este sacerdote en Dolores.', '¿Quién es Miguel Hidalgo?'),
      ],
    },
    {
      name: 'Cine',
      clues: [
        clue('Película de Pixar sobre Miguel, un niño que quiere ser músico y viaja a la Tierra de los Muertos.', '¿Qué es Coco?'),
        clue('En esta película de Disney, Timón y Pumba le enseñan a Simba el "Hakuna Matata".', '¿Qué es El rey león?'),
        clue('Este cómico mexicano, de "Ahí está el detalle", tiene su propio verbo: "cantinflear".', '¿Quién es Cantinflas?'),
        clue('Este director mexicano ganó el Óscar por La forma del agua.', '¿Quién es Guillermo del Toro?'),
        clue('Esta película de 2018, en blanco y negro, cuenta la historia de una familia en una colonia de la Ciudad de México.', '¿Qué es Roma (de Alfonso Cuarón)?'),
      ],
    },
    {
      name: 'Música y TV',
      clues: [
        clue('Él escribió la canción "El rey" ("Con dinero y sin dinero...").', '¿Quién es José Alfredo Jiménez?'),
        clue('Completa: "De colores, de colores se visten los campos en la ..."', '¿Qué es primavera?'),
        clue('En esta serie de Chespirito, un niño vive en una vecindad y a veces se esconde en un barril.', '¿Qué es El Chavo del 8?'),
        clue('Este cuarteto de Liverpool cantó "Hey Jude" y "Let It Be".', '¿Quiénes son The Beatles?'),
        clue('La "Reina del Tex-Mex" cantó "Bidi Bidi Bom Bom" y "Como la flor".', '¿Quién es Selena?'),
      ],
    },
  ],
};
