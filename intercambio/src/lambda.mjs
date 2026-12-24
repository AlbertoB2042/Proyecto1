// Entrada en AWS. El SDK de AWS ya viene incluido en Lambda: no hay que instalar nada.
import { DynamoDBClient, GetItemCommand, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { createApp } from './app.mjs';

const db = new DynamoDBClient({});
const TableName = process.env.TABLE_NAME;

// El intercambio y el Jeopardy viven cada uno en un solo registro con número de versión.
const keyOf = (id) => ({ id: { S: id } });
const store = {
  async load(id = 'intercambio') {
    const { Item } = await db.send(new GetItemCommand({ TableName, Key: keyOf(id), ConsistentRead: true }));
    if (!Item) return { state: null, version: 0 };
    return { state: JSON.parse(Item.data.S), version: Number(Item.version.N) };
  },
  async save(state, version, id = 'intercambio') {
    try {
      await db.send(
        new PutItemCommand({
          TableName,
          Item: { ...keyOf(id), data: { S: JSON.stringify(state) }, version: { N: String(version + 1) } },
          ConditionExpression: version ? '#v = :v' : 'attribute_not_exists(id)',
          ...(version && {
            ExpressionAttributeNames: { '#v': 'version' },
            ExpressionAttributeValues: { ':v': { N: String(version) } },
          }),
        }),
      );
      return true;
    } catch (error) {
      if (error.name === 'ConditionalCheckFailedException') return false;
      throw error;
    }
  },
};

const handle = createApp({ store, adminKey: process.env.ADMIN_KEY });

export const handler = (event) =>
  handle({
    method: event.requestContext.http.method,
    path: event.rawPath,
    body: event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body,
  });
