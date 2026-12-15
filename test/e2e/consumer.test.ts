import { Management } from "../../src/index.js"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { eventually, host, password, port, username, cleanRabbit, wait } from "../support/util.js"
import { createEnvironment, Environment } from "../../src/environment.js"
import { Connection } from "../../src/connection.js"
import { Queue } from "../../src/queue.js"
import { Exchange } from "../../src/exchange.js"
import { createAmqpMessage } from "../../src/message.js"
import { DeliveryContext } from "../../src/delivery_context.js"
import { Offset } from "../../src/utils.js"
import { Message } from "rhea"
import { createTcpProxy } from "../support/tcp_proxy.js"

describe("Consumer", () => {
  let environment: Environment
  let connection: Connection
  let management: Management
  let queue: Queue
  let deadLetterQueue: Queue
  let exchange: Exchange
  let deadLetterExchange: Exchange

  const exchangeName = "test-exchange"
  const queueName = "test-queue"
  const discardQueueName = "test-discard-queue"
  const requeueQueueName = "test-requeue-queue"
  const bindingKey = "test-binding"
  const streamName = "test-stream"
  const deadLetterExchangeName = "test-dead-letter-exchange"
  const deadLetterQueueName = "test-dead-letter-queue"
  const deadLetterBindingKey = "test-dead-letter-binding"

  beforeEach(async () => {
    environment = createEnvironment({
      host,
      port,
      username,
      password,
    })
    connection = await environment.createConnection()
    management = connection.management()
    queue = await management.declareQueue(queueName)
    await management.declareQueue(streamName, { type: "stream" })
    await management.declareQueue(discardQueueName, {
      type: "quorum",
      durable: true,
      arguments: {
        "x-dead-letter-exchange": deadLetterExchangeName,
        "x-dead-letter-routing-key": deadLetterBindingKey,
      },
    })
    await management.declareQueue(requeueQueueName, {
      type: "quorum",
      durable: true,
    })
    deadLetterQueue = await management.declareQueue(deadLetterQueueName, { exclusive: true })
    exchange = await management.declareExchange(exchangeName)
    deadLetterExchange = await management.declareExchange(deadLetterExchangeName, { type: "fanout", auto_delete: true })
    await management.bind(bindingKey, { source: exchange, destination: queue })
    await management.bind(deadLetterBindingKey, { source: deadLetterExchange, destination: deadLetterQueue })
  })

  afterEach(async () => {
    try {
      await cleanRabbit({ match: /test-/ })
      await connection.close()
      await environment.close()
    } catch (error) {
      console.error(error)
    }
  })

  test("consumer can handle a message published to an exchange", async () => {
    const publisher = await connection.createPublisher({ exchange: { name: exchangeName, routingKey: bindingKey } })
    const expectedBody = "ciao"
    await publisher.publish(createAmqpMessage({ body: expectedBody }))
    let received: string = ""

    const consumer = await connection.createConsumer({
      queue: { name: queueName },
      messageHandler: (context, message) => {
        context.accept()
        received = message.body
      },
    })
    consumer.start()

    await eventually(async () => {
      expect(received).to.be.eql(expectedBody)
    })
  })

  test("consumer can handle a message published to an exchange with the destination directly on the message", async () => {
    const publisher = await connection.createPublisher()
    const expectedBody = "ciao"
    await publisher.publish(
      createAmqpMessage({
        body: expectedBody,
        destination: { exchange: { name: exchangeName, routingKey: bindingKey } },
      })
    )
    let received: string = ""

    const consumer = await connection.createConsumer({
      queue: { name: queueName },
      messageHandler: (context, message) => {
        context.accept()
        received = message.body
      },
    })
    consumer.start()

    await eventually(() => {
      expect(received).to.be.eql(expectedBody)
    })
  })

  test("consumer can handle a message published to a queue", async () => {
    const publisher = await connection.createPublisher({ queue: { name: queueName } })
    const expectedBody = "ciao"
    await publisher.publish(
      createAmqpMessage({
        body: expectedBody,
      })
    )
    let received: string = ""

    const consumer = await connection.createConsumer({
      queue: { name: queueName },
      messageHandler: (context, message) => {
        context.accept()
        received = message.body
      },
    })
    consumer.start()

    await eventually(() => {
      expect(received).to.be.eql(expectedBody)
    })
  })

  test("consumer can handle message on stream", async () => {
    const publisher = await connection.createPublisher({ queue: { name: streamName } })
    const expectedBody = "ciao"
    await publisher.publish(
      createAmqpMessage({
        body: expectedBody,
      })
    )
    let received: string = ""

    const consumer = await connection.createConsumer({
      stream: {
        name: streamName,
        offset: Offset.first(),
      },
      messageHandler: (context, message) => {
        context.discard()
        received = message.body
      },
    })
    consumer.start()

    await eventually(() => {
      expect(received).to.be.eql(expectedBody)
    })
  })

  test("consumer can handle message on stream with message filters", async () => {
    const publisher = await connection.createPublisher({ queue: { name: streamName } })
    const filteredMessage = createAmqpMessage({
      body: "filtered",
      annotations: { "x-stream-filter-value": "invoices" },
    })
    const discardedMessage = createAmqpMessage({
      body: "filtered",
      annotations: { "x-stream-filter-value": "test" },
    })
    await publisher.publish(filteredMessage)
    await publisher.publish(discardedMessage)
    let received: string = ""

    const consumer = await connection.createConsumer({
      stream: {
        name: streamName,
        offset: Offset.first(),
        matchUnfiltered: true,
        filterValues: ["invoices"],
      },
      messageHandler: (context, message) => {
        if (
          message.message_annotations &&
          ["invoices"].includes(message.message_annotations["x-stream-filter-value"])
        ) {
          received = message.body
        }
        context.accept()
      },
    })
    consumer.start()

    await eventually(() => {
      expect(received).to.be.eql("filtered")
    })
  })

  test("consumer can handle message on stream with filter on message properties", async () => {
    const publisher = await connection.createPublisher({ queue: { name: streamName } })
    const filteredMessage = createAmqpMessage({
      body: "my body",
      message_properties: {
        subject: "foo",
      },
    })
    const discardedMessage = createAmqpMessage({
      body: "discard me",
      message_properties: {
        subject: "bar",
      },
    })
    await publisher.publish(filteredMessage)
    await publisher.publish(discardedMessage)
    let received: number = 0

    const consumer = await connection.createConsumer({
      stream: {
        name: streamName,
        offset: Offset.first(),
        matchUnfiltered: false,
        messagePropertiesFilter: { subject: "foo" },
      },
      messageHandler: (context) => {
        received++
        context.accept()
      },
    })
    consumer.start()

    await eventually(() => {
      expect(received).to.be.eql(1)
    })
  })

  test("consumer can handle message on stream with filter on application properties", async () => {
    const publisher = await connection.createPublisher({ queue: { name: streamName } })
    const filteredMessage = createAmqpMessage({
      body: "my body",
      application_properties: {
        test: "foo",
      },
    })
    const discardedMessage = createAmqpMessage({
      body: "discard me",
      application_properties: {
        test: "bar",
      },
    })
    await publisher.publish(filteredMessage)
    await publisher.publish(discardedMessage)
    let received: number = 0

    const consumer = await connection.createConsumer({
      stream: {
        name: streamName,
        offset: Offset.first(),
        matchUnfiltered: false,
        applicationPropertiesFilter: { test: "foo" },
      },
      messageHandler: (context) => {
        received++
        context.accept()
      },
    })
    consumer.start()

    await eventually(() => {
      expect(received).to.be.eql(1)
    })
  })

  test("consumer can handle message on stream with SQL filters on message properties", async () => {
    const publisher = await connection.createPublisher({ queue: { name: streamName } })
    const filteredMessage = createAmqpMessage({
      body: "my body",
      message_properties: {
        subject: "foo",
      },
    })
    const discardedMessage = createAmqpMessage({
      body: "discard me",
      message_properties: {
        subject: "bar",
      },
    })
    await publisher.publish(filteredMessage)
    await publisher.publish(discardedMessage)
    let received: string = ""

    const consumer = await connection.createConsumer({
      stream: {
        name: streamName,
        offset: Offset.first(),
        matchUnfiltered: false,
        sqlFilter: "properties.subject = 'foo'",
      },
      messageHandler: (context, message) => {
        if (message.subject && message.subject == "foo") {
          received = message.body
        }
        context.accept()
      },
    })
    consumer.start()

    await eventually(() => {
      expect(received).to.be.eql("my body")
    })
  })

  test("consumer can handle message on stream with SQL filters on message application properties", async () => {
    const publisher = await connection.createPublisher({ queue: { name: streamName } })
    const filteredMessage = createAmqpMessage({
      body: "my body",
      application_properties: {
        test: "foo",
      },
    })
    const discardedMessage = createAmqpMessage({
      body: "discard me",
      application_properties: {
        test: "bar",
      },
    })
    await publisher.publish(filteredMessage)
    await publisher.publish(discardedMessage)
    let received: string = ""

    const consumer = await connection.createConsumer({
      stream: {
        name: streamName,
        offset: Offset.first(),
        matchUnfiltered: false,
        sqlFilter: "application_properties.test = 'foo'",
      },
      messageHandler: (context, message) => {
        if (message.application_properties && message.application_properties.test == "foo") {
          received = message.body
        }
        context.accept()
      },
    })
    consumer.start()

    await eventually(() => {
      expect(received).to.be.eql("my body")
    })
  })

  test("consumer can discard a message published to a queue", async () => {
    const publisher = await connection.createPublisher({ queue: { name: discardQueueName } })
    const expectedBody = "ciao"
    await publisher.publish(
      createAmqpMessage({
        body: expectedBody,
      })
    )
    let received: string = ""

    const consumer = await connection.createConsumer({
      queue: { name: discardQueueName },
      messageHandler: (context, message) => {
        context.discard()
        received = message.body
      },
    })
    consumer.start()

    await eventually(async () => {
      expect(received).to.be.eql(expectedBody)
      const deadLetterInfo = await management.getQueueInfo(deadLetterQueueName)
      expect(deadLetterInfo.getInfo.messageCount).eql(1)
    })
  })

  test("consumer can discard a message with annotations in a queue", async () => {
    const publisher = await connection.createPublisher({ queue: { name: discardQueueName } })
    const expectedBody = "ciao"
    await publisher.publish(
      createAmqpMessage({
        body: expectedBody,
      })
    )
    let receivedAnnotationValue: string | undefined = ""
    const consumer = await connection.createConsumer({
      queue: { name: discardQueueName },
      messageHandler: (context) => {
        context.discard({ "x-opt-annotation-key": "annotation-value" })
      },
    })
    consumer.start()
    await wait(2000)
    consumer.close()
    await wait(3000)

    const consumerDeadLetter = await connection.createConsumer({
      queue: { name: deadLetterQueueName },
      messageHandler: (context, message) => {
        receivedAnnotationValue = message.message_annotations
          ? message.message_annotations["x-opt-annotation-key"]
          : undefined
        context.accept()
      },
    })
    consumerDeadLetter.start()
    await wait(3000)

    await eventually(() => {
      expect(receivedAnnotationValue).eql("annotation-value")
    })
  }, 15000)

  test("consumer can requeue a message in a queue", async () => {
    let toRequeue = true
    const messages: Message[] = []
    const consumer = await connection.createConsumer({
      queue: { name: requeueQueueName },
      messageHandler: (context, message) => {
        messages.push(message)
        if (toRequeue) {
          toRequeue = false
          context.requeue()
          return
        }
        context.accept()
      },
    })

    consumer.start()
    const publisher = await connection.createPublisher({ queue: { name: requeueQueueName } })
    const expectedBody = "ciao"
    await publisher.publish(
      createAmqpMessage({
        body: expectedBody,
      })
    )

    await eventually(async () => {
      expect(toRequeue).eql(false)
      expect(messages).lengthOf(2)
    })
  })

  test("pre-settled consumer can handle a message without settling", async () => {
    const publisher = await connection.createPublisher({ queue: { name: queueName } })
    const expectedBody = "ciao"
    await publisher.publish(createAmqpMessage({ body: expectedBody }))
    let received: string = ""

    const consumer = await connection.createConsumer({
      queue: { name: queueName },
      preSettled: true,
      messageHandler: (_context, message) => {
        received = message.body
      },
    })
    consumer.start()

    await eventually(() => {
      expect(received).to.be.eql(expectedBody)
    })
  })

  test("pre-settled consumer context throws on settle attempt", async () => {
    const publisher = await connection.createPublisher({ queue: { name: queueName } })
    await publisher.publish(createAmqpMessage({ body: "ciao" }))
    let error: Error | undefined

    const consumer = await connection.createConsumer({
      queue: { name: queueName },
      preSettled: true,
      messageHandler: (context) => {
        try {
          context.accept()
        } catch (e) {
          error = e as Error
        }
      },
    })
    consumer.start()

    await eventually(() => {
      expect(error).toBeDefined()
      expect(error!.message).to.include("Pre-settle")
    })
  })

  test("consumer can requeue a message with annotations in a queue", async () => {
    let toRequeue = true
    const messages: Message[] = []
    const consumer = await connection.createConsumer({
      queue: { name: requeueQueueName },
      messageHandler: (context, message) => {
        messages.push(message)
        if (toRequeue) {
          toRequeue = false
          context.requeue({ "x-opt-annotation-key": "annotation-value" })
          return
        }
        context.accept()
      },
    })

    consumer.start()
    const publisher = await connection.createPublisher({ queue: { name: requeueQueueName } })
    const expectedBody = "ciao"
    await publisher.publish(
      createAmqpMessage({
        body: expectedBody,
      })
    )

    await eventually(async () => {
      expect(toRequeue).eql(false)
      expect(messages).lengthOf(2)
      expect(messages[0].message_annotations!["x-opt-annotation-key"]).toBeUndefined()
      expect(messages[0].message_annotations!["x-delivery-count"]).toBeUndefined()
      expect(messages[1].message_annotations!["x-opt-annotation-key"]).toEqual("annotation-value")
    })
  }, 15000)

  test("consumer can requeue a message as a failed delivery in a queue", async () => {
    const messages: Message[] = []
    const consumer = await connection.createConsumer({
      queue: { name: requeueQueueName },
      messageHandler: (context, message) => {
        messages.push(message)
        if (messages.length === 1) {
          context.requeueFailed({ "x-opt-annotation-key": "annotation-value" })
          return
        }
        context.accept()
      },
    })

    consumer.start()
    const publisher = await connection.createPublisher({ queue: { name: requeueQueueName } })
    await publisher.publish(createAmqpMessage({ body: "ciao" }))

    await eventually(async () => {
      expect(messages).lengthOf(2)
      expect(messages[0].message_annotations!["x-delivery-count"]).toBeUndefined()
      expect(messages[1].message_annotations!["x-delivery-count"]).toEqual(1)
      expect(messages[1].message_annotations!["x-opt-annotation-key"]).toEqual("annotation-value")
    })
  }, 15000)

  test("consumer dead-letters a message requeued as a failed delivery past the delivery limit", async () => {
    const deliveryLimitQueueName = "test-delivery-limit-queue"
    await management.declareQueue(deliveryLimitQueueName, {
      type: "quorum",
      deliveryLimit: 1,
      arguments: {
        "x-dead-letter-exchange": deadLetterExchangeName,
        "x-dead-letter-routing-key": deadLetterBindingKey,
      },
    })
    let deliveries = 0
    const consumer = await connection.createConsumer({
      queue: { name: deliveryLimitQueueName },
      messageHandler: (context) => {
        deliveries++
        context.requeueFailed()
      },
    })

    consumer.start()
    const publisher = await connection.createPublisher({ queue: { name: deliveryLimitQueueName } })
    await publisher.publish(createAmqpMessage({ body: "ciao" }))

    await eventually(async () => {
      expect(deliveries).eql(2)
      const deadLetterInfo = await management.getQueueInfo(deadLetterQueueName)
      expect(deadLetterInfo.getInfo.messageCount).eql(1)
    })
  }, 15000)

  test("consumer with initialCredits never holds more unsettled messages than its credits", async () => {
    const publisher = await connection.createPublisher({ queue: { name: queueName } })
    for (let i = 0; i < 20; i++) {
      await publisher.publish(createAmqpMessage({ body: `message-${i}` }))
    }
    let received = 0
    let settleImmediately = false
    const pendingContexts: DeliveryContext[] = []

    const consumer = await connection.createConsumer({
      queue: { name: queueName },
      initialCredits: 3,
      messageHandler: (context) => {
        received++
        if (settleImmediately) {
          context.accept()
          return
        }
        pendingContexts.push(context)
      },
    })
    consumer.start()

    await eventually(() => {
      expect(received).to.be.eql(3)
    })
    await wait(1000)
    expect(received).to.be.eql(3)

    settleImmediately = true
    pendingContexts.splice(0).forEach((context) => context.accept())

    await eventually(async () => {
      expect(received).to.be.eql(20)
      const queueInfo = await management.getQueueInfo(queueName)
      expect(queueInfo.getInfo.messageCount).eql(0)
    })
  }, 15000)

  test("consumer with initialCredits keeps consuming when messages are discarded or requeued", async () => {
    const publisher = await connection.createPublisher({ queue: { name: discardQueueName } })
    for (let i = 0; i < 5; i++) {
      await publisher.publish(createAmqpMessage({ body: `message-${i}` }))
    }
    let received = 0

    const consumer = await connection.createConsumer({
      queue: { name: discardQueueName },
      initialCredits: 1,
      messageHandler: (context) => {
        received++
        context.discard()
      },
    })
    consumer.start()

    await eventually(async () => {
      expect(received).to.be.eql(5)
      const deadLetterInfo = await management.getQueueInfo(deadLetterQueueName)
      expect(deadLetterInfo.getInfo.messageCount).eql(5)
    })
  }, 15000)

  test("pre-settled consumer with initialCredits keeps consuming without explicit settlement", async () => {
    const publisher = await connection.createPublisher({ queue: { name: queueName } })
    for (let i = 0; i < 5; i++) {
      await publisher.publish(createAmqpMessage({ body: `message-${i}` }))
    }
    let received = 0

    const consumer = await connection.createConsumer({
      queue: { name: queueName },
      preSettled: true,
      initialCredits: 2,
      messageHandler: () => {
        received++
      },
    })
    consumer.start()

    await eventually(() => {
      expect(received).to.be.eql(5)
    })
  })

  test("createConsumer throws when initialCredits is not a positive integer", async () => {
    for (const initialCredits of [0, -1, 1.5]) {
      await expect(
        connection.createConsumer({
          queue: { name: queueName },
          initialCredits,
          messageHandler: () => {
            return
          },
        })
      ).rejects.toThrow("initialCredits must be a positive integer")
    }
  })

  test("consumer with initialCredits keeps consuming after a reconnection", async () => {
    const proxy = await createTcpProxy(host, port)
    const proxiedEnvironment = createEnvironment({ host: "localhost", port: proxy.port, username, password })
    try {
      const proxiedConnection = await proxiedEnvironment.createConnection()
      let received = 0
      const consumer = await proxiedConnection.createConsumer({
        queue: { name: queueName },
        initialCredits: 2,
        messageHandler: (context) => {
          received++
          context.accept()
        },
      })
      consumer.start()

      proxy.dropConnections()
      const publisher = await connection.createPublisher({ queue: { name: queueName } })
      for (let i = 0; i < 5; i++) {
        await publisher.publish(createAmqpMessage({ body: `message-${i}` }))
      }

      await eventually(() => {
        expect(received).to.be.eql(5)
      }, 10000)
    } finally {
      await proxiedEnvironment.close()
      await proxy.close()
    }
  }, 15000)

  test("pre-settled consumer with initialCredits keeps consuming after a reconnection", async () => {
    const proxy = await createTcpProxy(host, port)
    const proxiedEnvironment = createEnvironment({ host: "localhost", port: proxy.port, username, password })
    try {
      const proxiedConnection = await proxiedEnvironment.createConnection()
      let received = 0
      const consumer = await proxiedConnection.createConsumer({
        queue: { name: queueName },
        preSettled: true,
        initialCredits: 2,
        messageHandler: () => {
          received++
        },
      })
      consumer.start()

      proxy.dropConnections()
      const publisher = await connection.createPublisher({ queue: { name: queueName } })
      for (let i = 0; i < 5; i++) {
        await publisher.publish(createAmqpMessage({ body: `message-${i}` }))
      }

      await eventually(() => {
        expect(received).to.be.eql(5)
      }, 10000)
    } finally {
      await proxiedEnvironment.close()
      await proxy.close()
    }
  }, 15000)

  test("starting a consumer with initialCredits twice does not grant more credits", async () => {
    const publisher = await connection.createPublisher({ queue: { name: queueName } })
    for (let i = 0; i < 5; i++) {
      await publisher.publish(createAmqpMessage({ body: `message-${i}` }))
    }
    let received = 0

    const consumer = await connection.createConsumer({
      queue: { name: queueName },
      initialCredits: 2,
      messageHandler: () => {
        received++
      },
    })
    consumer.start()
    consumer.start()

    await eventually(() => {
      expect(received).to.be.eql(2)
    })
    await wait(1000)
    expect(received).to.be.eql(2)
  }, 15000)

  test("consumer with initialCredits holds no more unsettled messages than its credits after a reconnection", async () => {
    const proxy = await createTcpProxy(host, port)
    const proxiedEnvironment = createEnvironment({ host: "localhost", port: proxy.port, username, password })
    try {
      const publisher = await connection.createPublisher({ queue: { name: queueName } })
      for (let i = 0; i < 10; i++) {
        await publisher.publish(createAmqpMessage({ body: `message-${i}` }))
      }
      const proxiedConnection = await proxiedEnvironment.createConnection()
      let received = 0
      const consumer = await proxiedConnection.createConsumer({
        queue: { name: queueName },
        initialCredits: 3,
        messageHandler: () => {
          received++
        },
      })
      consumer.start()
      await eventually(() => expect(received).to.be.eql(3))

      proxy.dropConnections()

      // the 3 unsettled messages go back to the queue and the new link gets 3 credits again
      await eventually(() => expect(received).to.be.eql(6), 10000)
      await wait(1000)
      expect(received).to.be.eql(6)
    } finally {
      await proxiedEnvironment.close()
      await proxy.close()
    }
  }, 30000)

  test("settling messages delivered before a reconnection does not grant more credits", async () => {
    const proxy = await createTcpProxy(host, port)
    const proxiedEnvironment = createEnvironment({ host: "localhost", port: proxy.port, username, password })
    try {
      const publisher = await connection.createPublisher({ queue: { name: queueName } })
      for (let i = 0; i < 10; i++) {
        await publisher.publish(createAmqpMessage({ body: `message-${i}` }))
      }
      const proxiedConnection = await proxiedEnvironment.createConnection()
      const contexts: DeliveryContext[] = []
      const consumer = await proxiedConnection.createConsumer({
        queue: { name: queueName },
        initialCredits: 3,
        messageHandler: (context) => {
          contexts.push(context)
        },
      })
      consumer.start()
      await eventually(() => expect(contexts.length).to.be.eql(3))

      proxy.dropConnections()
      await eventually(() => expect(contexts.length).to.be.eql(6), 10000)

      // the messages of the old link were already requeued by the broker
      contexts.slice(0, 3).forEach((context) => context.accept())
      await wait(1000)
      expect(contexts.length).to.be.eql(6)
    } finally {
      await proxiedEnvironment.close()
      await proxy.close()
    }
  }, 30000)
})
