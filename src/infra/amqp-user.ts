/** The user of the RabbitMQ connection, as amqplib reads it from the URL (guest when the URL names none). */
export const connectionUser = (url: string): string => decodeURIComponent(new URL(url).username) || 'guest'
