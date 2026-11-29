// amqplib ships no types and the types package is not installed: the replay script uses a small part of it
declare module 'amqplib' {
  interface Message {
    content: Buffer
    properties: { headers?: Record<string, unknown>; messageId?: string; contentType?: string }
  }
  interface ConfirmChannel {
    checkQueue(queue: string): Promise<{ messageCount: number }>
    get(queue: string, options: { noAck: boolean }): Promise<Message | false>
    ack(message: Message): void
    nack(message: Message, allUpTo: boolean, requeue: boolean): void
    publish(exchange: string, routingKey: string, content: Buffer, options: object, callback: (err: Error | null) => void): boolean
    close(): Promise<void>
  }
  interface Connection {
    createConfirmChannel(): Promise<ConfirmChannel>
    close(): Promise<void>
  }
  const amqp: { connect(url: string): Promise<Connection> }
  export default amqp
}
