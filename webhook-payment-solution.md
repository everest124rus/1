 Решение: Надежный webhook платежа и подписка

 Часть 1. Схема данных и уникальности

 Таблица users

prisma
model User {
  id        String   @id @default(uuid())
  email     String   @unique // Уникальный: один email = один пользователь
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
  
  subscriptions Subscription[]
  payments      Payment[]
  
  @@index([email]) // Быстрый поиск по email
}


Уникальности:
- email - уникальный, т.к. это основной идентификатор пользователя для magic link auth

Индексы:
- email - для быстрого поиска при обработке webhook



 Таблица subscriptions

prisma
model Subscription {
  id              String   @id @default(uuid())
  userId          String
  status          String   // 'active', 'expired', 'cancelled', 'pending'
  planId          String   // ID плана подписки
  planAmount      Decimal  // Сумма плана (для валидации)
  startedAt       DateTime?
  expiresAt       DateTime?
  createdAt       DateTime @default(now())
  updatedAt       DateTime @updatedAt
  
  user            User     @relation(fields: [userId], references: [id], onDelete: Cascade)
  payments        Payment[]
  
  @@index([userId, status]) // Поиск активных подписок пользователя
  @@index([expiresAt])      // Поиск истекающих подписок
}


Уникальности:
- Нет строгих уникальных ограничений (пользователь может иметь несколько подписок в истории)

Индексы:
- userId + status - для быстрого поиска активной подписки пользователя
- expiresAt - для фоновых задач продления/отмены

Статусы:
- pending - создана, ожидает первого платежа
- active - активна, платежи проходят
- expired - истекла
- cancelled - отменена пользователем



 Таблица payments

prisma
model Payment {
  id                String   @id @default(uuid())
  userId            String
  subscriptionId    String?
  externalPaymentId String   @unique // ID платежа от платежной системы (Tilda)
  amount            Decimal
  currency          String   @default("USD")
  status            String   // 'pending', 'completed', 'failed', 'refunded'
  webhookEventId    String?  // Связь с webhook_events для трейсинга
  processedAt       DateTime?
  createdAt         DateTime @default(now())
  updatedAt         DateTime @updatedAt
  
  user              User     @relation(fields: [userId], references: [id], onDelete: Cascade)
  subscription      Subscription? @relation(fields: [subscriptionId], references: [id])
  webhookEvent      WebhookEvent?
  
  @@index([externalPaymentId]) // Быстрая дедупликация по внешнему ID
  @@index([userId, status])    // Поиск платежей пользователя
  @@index([subscriptionId])     // Платежи по подписке
}


Уникальности:
- externalPaymentId - КРИТИЧНО: уникальный, предотвращает дубликаты платежей при повторных webhook

Индексы:
- externalPaymentId - для быстрой проверки существования платежа (дедупликация)
- userId + status - для поиска платежей пользователя
- subscriptionId - для связи с подпиской

Статусы:
- pending - платеж создан, ожидает подтверждения
- completed - успешно обработан, подписка активирована/продлена
- failed - платеж не прошел
- refunded - возврат средств



 Таблица webhook_events

prisma
model WebhookEvent {
  id                String   @id @default(uuid())
  externalPaymentId String   // Может повторяться (для трейсинга)
  payload           Json     // Полный payload webhook для дебага
  signature         String?  // Подпись для валидации
  status            String   // 'pending', 'processed', 'failed', 'duplicate'
  errorMessage      String?
  retryCount        Int      @default(0)
  processedAt       DateTime?
  createdAt         DateTime @default(now())
  
  payment           Payment?
  
  @@index([externalPaymentId, status]) // Поиск обработанных событий
  @@index([status, createdAt])          // Поиск необработанных событий для retry
  @@index([createdAt])                  // Анализ по времени
}


Уникальности:
- Нет строгих уникальных ограничений (одно событие может прийти несколько раз)

Индексы:
- externalPaymentId + status - для проверки уже обработанных событий
- status + createdAt - для фоновых задач повторной обработки
- createdAt - для анализа временных паттернов

Статусы:
- pending - получено, ожидает обработки
- processed - успешно обработано
- failed - ошибка обработки (можно retry)
- duplicate - дубликат, пропущено



 Часть 2. Пошаговая логика обработчика webhook

 Псевдокод обработчика

typescript
async function handleWebhook(request: WebhookRequest) {
  const startTime = Date.now();
  const webhookId = generateUUID();
  
  try {
    // ШАГ 1: Валидация входа
    log.info('webhook_received', {
      webhookId,
      headers: request.headers,
      bodySize: request.body.length,
      timestamp: new Date().toISOString()
    });
    
    if (!request.body || typeof request.body !== 'object') {
      log.warn('webhook_invalid_body', { webhookId });
      return { status: 400, body: { error: 'Invalid request body' } };
    }
    
    // ШАГ 2: Проверка подписи/секрета
    const signature = request.headers['x-signature'] || request.headers['x-webhook-signature'];
    const secret = process.env.WEBHOOK_SECRET;
    
    if (!validateSignature(request.body, signature, secret)) {
      log.error('webhook_invalid_signature', {
        webhookId,
        signature: signature?.substring(0, 10) + '...',
        ip: request.ip
      });
      metrics.increment('webhook.signature_invalid');
      return { status: 401, body: { error: 'Invalid signature' } };
    }
    
    // ШАГ 3: Извлечение критичных полей
    const externalPaymentId = request.body.payment_id || request.body.id;
    const email = request.body.email || request.body.customer_email;
    const amount = parseFloat(request.body.amount);
    const currency = request.body.currency || 'USD';
    const paymentStatus = request.body.status; // 'success', 'failed', etc.
    
    if (!externalPaymentId) {
      log.error('webhook_missing_payment_id', { webhookId, body: request.body });
      return { status: 400, body: { error: 'Missing payment_id' } };
    }
    
    // ШАГ 4: Сохранение webhook события (для дебага и трейсинга)
    const webhookEvent = await db.webhookEvent.create({
      data: {
        externalPaymentId,
        payload: request.body,
        signature: signature?.substring(0, 50),
        status: 'pending'
      }
    });
    
    // ШАГ 5: Дедупликация - проверка существующего платежа
    const existingPayment = await db.payment.findUnique({
      where: { externalPaymentId },
      include: { subscription: true }
    });
    
    if (existingPayment) {
      log.info('webhook_duplicate_payment', {
        webhookId,
        paymentId: existingPayment.id,
        externalPaymentId,
        currentStatus: existingPayment.status
      });
      
      await db.webhookEvent.update({
        where: { id: webhookEvent.id },
        data: { status: 'duplicate', processedAt: new Date() }
      });
      
      // Идемпотентность: возвращаем успех, даже если это дубликат
      return { status: 200, body: { message: 'Payment already processed', paymentId: existingPayment.id } };
    }
    
    // ШАГ 6: Транзакция - атомарная обработка
    const result = await db.$transaction(async (tx) => {
      // 6.1: Поиск или создание пользователя
      let user = null;
      if (email) {
        user = await tx.user.findUnique({ where: { email } });
        if (!user) {
          log.warn('webhook_user_not_found', { webhookId, email, externalPaymentId });
          // В зависимости от бизнес-логики: создаем или возвращаем ошибку
          // Для MVP: создаем пользователя
          user = await tx.user.create({
            data: { email }
          });
          log.info('webhook_user_created', { webhookId, userId: user.id, email });
        }
      } else {
        // Если нет email, но есть externalPaymentId - ищем по предыдущим платежам
        const previousPayment = await tx.payment.findFirst({
          where: { externalPaymentId: { contains: externalPaymentId.substring(0, 10) } },
          orderBy: { createdAt: 'desc' }
        });
        if (previousPayment) {
          user = await tx.user.findUnique({ where: { id: previousPayment.userId } });
        }
      }
      
      if (!user) {
        throw new Error('Cannot identify user for payment');
      }
      
      // 6.2: Валидация суммы (если есть активная подписка)
      const activeSubscription = await tx.subscription.findFirst({
        where: {
          userId: user.id,
          status: 'active'
        },
        orderBy: { createdAt: 'desc' }
      });
      
      if (activeSubscription && paymentStatus === 'success') {
        const expectedAmount = activeSubscription.planAmount;
        const tolerance = 0.01; // Допустимое отклонение
        
        if (Math.abs(amount - Number(expectedAmount)) > tolerance) {
          log.warn('webhook_amount_mismatch', {
            webhookId,
            expected: expectedAmount,
            received: amount,
            subscriptionId: activeSubscription.id
          });
          // Решение: принимаем платеж, но логируем предупреждение
          // В прод: можно добавить алерт или ручную проверку
        }
      }
      
      // 6.3: Создание платежа
      const paymentStatusDb = paymentStatus === 'success' ? 'completed' : 
                              paymentStatus === 'failed' ? 'failed' : 'pending';
      
      const payment = await tx.payment.create({
        data: {
          userId: user.id,
          subscriptionId: activeSubscription?.id || null,
          externalPaymentId,
          amount,
          currency,
          status: paymentStatusDb,
          webhookEventId: webhookEvent.id,
          processedAt: paymentStatusDb === 'completed' ? new Date() : null
        }
      });
      
      // 6.4: Активация или продление подписки (только для успешных платежей)
      if (paymentStatus === 'success') {
        if (activeSubscription) {
          // Продление существующей подписки
          const newExpiresAt = calculateNewExpiry(activeSubscription.expiresAt);
          await tx.subscription.update({
            where: { id: activeSubscription.id },
            data: {
              expiresAt: newExpiresAt,
              status: 'active',
              updatedAt: new Date()
            }
          });
          
          log.info('webhook_subscription_renewed', {
            webhookId,
            subscriptionId: activeSubscription.id,
            newExpiresAt
          });
        } else {
          // Создание новой подписки
          // Предполагаем, что planId и planAmount приходят в webhook или определяются по сумме
          const planId = request.body.plan_id || determinePlanByAmount(amount);
          const planAmount = amount;
          
          const newSubscription = await tx.subscription.create({
            data: {
              userId: user.id,
              status: 'active',
              planId,
              planAmount,
              startedAt: new Date(),
              expiresAt: calculateInitialExpiry() // +1 месяц, +1 год и т.д.
            }
          });
          
          // Обновляем payment с subscriptionId
          await tx.payment.update({
            where: { id: payment.id },
            data: { subscriptionId: newSubscription.id }
          });
          
          log.info('webhook_subscription_created', {
            webhookId,
            subscriptionId: newSubscription.id,
            userId: user.id
          });
        }
      }
      
      // 6.5: Обновление статуса webhook события
      await tx.webhookEvent.update({
        where: { id: webhookEvent.id },
        data: {
          status: 'processed',
          processedAt: new Date()
        }
      });
      
      return { payment, user };
    }, {
      timeout: 10000, // 10 секунд таймаут транзакции
      isolationLevel: 'Serializable' // Максимальная изоляция для предотвращения race conditions
    });
    
    // ШАГ 7: Успешный ответ
    metrics.increment('webhook.processed.success');
    metrics.timing('webhook.processing_time', Date.now() - startTime);
    
    log.info('webhook_processed_success', {
      webhookId,
      paymentId: result.payment.id,
      userId: result.user.id,
      processingTime: Date.now() - startTime
    });
    
    return {
      status: 200,
      body: {
        message: 'Webhook processed successfully',
        paymentId: result.payment.id
      }
    };
    
  } catch (error) {
    // ШАГ 8: Обработка ошибок
    const errorId = generateUUID();
    
    log.error('webhook_processing_error', {
      webhookId,
      errorId,
      error: error.message,
      stack: error.stack,
      externalPaymentId: request.body?.payment_id || request.body?.id,
      processingTime: Date.now() - startTime
    });
    
    metrics.increment('webhook.processed.error');
    
    // Обновляем статус webhook события
    try {
      await db.webhookEvent.update({
        where: { id: webhookEvent?.id },
        data: {
          status: 'failed',
          errorMessage: error.message.substring(0, 500),
          retryCount: { increment: 1 }
        }
      });
    } catch (updateError) {
      log.error('webhook_event_update_failed', { webhookId, error: updateError.message });
    }
    
    // Определяем статус ответа
    if (error.message.includes('timeout') || error.message.includes('connection')) {
      // 5xx - временная ошибка, можно retry
      return { status: 503, body: { error: 'Service temporarily unavailable', errorId } };
    } else if (error.message.includes('validation') || error.message.includes('Invalid')) {
      // 4xx - клиентская ошибка, retry не поможет
      return { status: 400, body: { error: 'Invalid request', errorId } };
    } else {
      // 5xx - серверная ошибка
      return { status: 500, body: { error: 'Internal server error', errorId } };
    }
  }
}

// Вспомогательные функции
function validateSignature(body: any, signature: string, secret: string): boolean {
  const payload = JSON.stringify(body);
  const expectedSignature = crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('hex');
  return crypto.timingSafeEqual(
    Buffer.from(signature || ''),
    Buffer.from(expectedSignature)
  );
}

function calculateNewExpiry(currentExpiresAt: DateTime | null): DateTime {
  const base = currentExpiresAt || new Date();
  const newDate = new Date(base);
  newDate.setMonth(newDate.getMonth() + 1); // +1 месяц
  return newDate;
}

function calculateInitialExpiry(): DateTime {
  const date = new Date();
  date.setMonth(date.getMonth() + 1); // +1 месяц
  return date;
}

function determinePlanByAmount(amount: number): string {
  // Логика определения плана по сумме
  if (amount >= 100) return 'premium';
  if (amount >= 50) return 'standard';
  return 'basic';
}


 Обоснование статусов ответов:

- 200 OK - успешная обработка (включая дубликаты - идемпотентность)
- 400 Bad Request - невалидные данные (нет payment_id, невалидный body)
- 401 Unauthorized - невалидная подпись
- 500 Internal Server Error - серверная ошибка (БД, логика)
- 503 Service Unavailable - временная недоступность (таймаут, перегрузка)



 Часть 3. Edge cases

 1. Webhook пришел дважды

Решение:
- Проверка externalPaymentId в БД перед обработкой
- Если платеж существует → возвращаем 200, помечаем webhook_event как duplicate
- Идемпотентность: повторный запрос не меняет состояние системы



 2. Webhook пришел раньше создания user

Решение:
- Если email есть в webhook → создаем пользователя автоматически
- Если email нет → ищем по предыдущим платежам с похожим externalPaymentId
- Если не нашли → возвращаем 400 с требованием email
- Логирование: предупреждение о создании пользователя через webhook



 3. Webhook пришел без email, но есть externalPaymentId

Решение:
- Ищем предыдущие платежи с похожим externalPaymentId (по префиксу или паттерну)
- Если нашли → используем userId из предыдущего платежа
- Если не нашли → возвращаем 400 (требуем email или user_id)
- Альтернатива: если платежная система гарантирует уникальность externalPaymentId → можно создать анонимного пользователя



 4. Webhook пришел с другой суммой, чем план

Решение:
- Логируем предупреждение с разницей сумм
- Принимаем платеж (сумма может отличаться из-за налогов, скидок, валютных конвертаций)
- Активируем/продлеваем подписку
- Алерт: если разница > 10% → отправляем алерт для ручной проверки
- В прод: можно добавить валидацию с белым списком допустимых сумм



 5. Webhook пришел через неделю

Решение:
- Проверяем createdAt в payload (если есть)
- Если событие старше 7 дней → логируем предупреждение, но обрабатываем
- Если подписка уже истекла → активируем новую подписку с текущей датой
- Если подписка активна → продлеваем от текущей даты истечения
- Метрика: время между событием и обработкой



 6. Сервер упал после записи payment, но до subscription

Решение:
- Транзакция: все операции в одной транзакции БД → либо все, либо ничего
- Восстановление: фоновый джоб проверяет платежи со статусом completed, но без обновленной подписки
- Джоб восстановления:
  typescript
  async function recoverFailedSubscriptions() {
    const orphanPayments = await db.payment.findMany({
      where: {
        status: 'completed',
        subscription: null // или subscription.status !== 'active'
      },
      include: { user: true }
    });
    
    for (const payment of orphanPayments) {
      await activateSubscriptionForPayment(payment);
    }
  }
  
- Логирование: при каждом платеже логируем шаги транзакции



 Часть 4. Debuggability и наблюдаемость

 Минимальные логи (обязательные поля)

 1. При получении webhook:
typescript
log.info('webhook_received', {
  webhookId: string,           // Уникальный ID для трейсинга
  timestamp: ISO string,       // Время получения
  externalPaymentId: string,   // ID платежа от Tilda
  ip: string,                  // IP отправителя
  userAgent: string,            // User-Agent
  bodySize: number,            // Размер payload
  signaturePresent: boolean    // Есть ли подпись
});


 2. При валидации:
typescript
log.info('webhook_validated', {
  webhookId: string,
  signatureValid: boolean,
  hasEmail: boolean,
  hasPaymentId: boolean,
  amount: number
});


 3. При дедупликации:
typescript
log.info('webhook_duplicate_check', {
  webhookId: string,
  externalPaymentId: string,
  isDuplicate: boolean,
  existingPaymentId?: string
});


 4. При обработке платежа:
typescript
log.info('payment_created', {
  webhookId: string,
  paymentId: string,
  userId: string,
  externalPaymentId: string,
  amount: number,
  status: string
});


 5. При активации подписки:
typescript
log.info('subscription_updated', {
  webhookId: string,
  subscriptionId: string,
  userId: string,
  action: 'created' | 'renewed',
  expiresAt: ISO string,
  previousExpiresAt?: ISO string
});


 6. При ошибках:
typescript
log.error('webhook_error', {
  webhookId: string,
  errorId: string,            // Уникальный ID ошибки
  error: string,              // Сообщение ошибки
  stack: string,              // Stack trace
  externalPaymentId: string,
  userId?: string,
  step: string,               // На каком шаге упало
  processingTime: number      // Сколько времени обрабатывалось
});


 7. При транзакции:
typescript
log.info('transaction_started', {
  webhookId: string,
  externalPaymentId: string
});

log.info('transaction_committed', {
  webhookId: string,
  duration: number
}); Решение: Надежный webhook платежа и подписка

 Часть 1. Схема данных и уникальности

 Таблица users

prisma
model User {
  id        String   @id @default(uuid())
  email     String   @unique // Уникальный: один email = один пользователь
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
  
  subscriptions Subscription[]
  payments      Payment[]
  
  @@index([email]) // Быстрый поиск по email
}


Уникальности:
- email - уникальный, т.к. это основной идентификатор пользователя для magic link auth

Индексы:
- email - для быстрого поиска при обработке webhook



 Таблица subscriptions

prisma
model Subscription {
  id              String   @id @default(uuid())
  userId          String
  status          String   // 'active', 'expired', 'cancelled', 'pending'
  planId          String   // ID плана подписки
  planAmount      Decimal  // Сумма плана (для валидации)
  startedAt       DateTime?
  expiresAt       DateTime?
  createdAt       DateTime @default(now())
  updatedAt       DateTime @updatedAt
  
  user            User     @relation(fields: [userId], references: [id], onDelete: Cascade)
  payments        Payment[]
  
  @@index([userId, status]) // Поиск активных подписок пользователя
  @@index([expiresAt])      // Поиск истекающих подписок
}


Уникальности:
- Нет строгих уникальных ограничений (пользователь может иметь несколько подписок в истории)

Индексы:
- userId + status - для быстрого поиска активной подписки пользователя
- expiresAt - для фоновых задач продления/отмены

Статусы:
- pending - создана, ожидает первого платежа
- active - активна, платежи проходят
- expired - истекла
- cancelled - отменена пользователем



 Таблица payments

prisma
model Payment {
  id                String   @id @default(uuid())
  userId            String
  subscriptionId    String?
  externalPaymentId String   @unique // ID платежа от платежной системы (Tilda)
  amount            Decimal
  currency          String   @default("USD")
  status            String   // 'pending', 'completed', 'failed', 'refunded'
  webhookEventId    String?  // Связь с webhook_events для трейсинга
  processedAt       DateTime?
  createdAt         DateTime @default(now())
  updatedAt         DateTime @updatedAt
  
  user              User     @relation(fields: [userId], references: [id], onDelete: Cascade)
  subscription      Subscription? @relation(fields: [subscriptionId], references: [id])
  webhookEvent      WebhookEvent?
  
  @@index([externalPaymentId]) // Быстрая дедупликация по внешнему ID
  @@index([userId, status])    // Поиск платежей пользователя
  @@index([subscriptionId])     // Платежи по подписке
}


Уникальности:
- externalPaymentId - КРИТИЧНО: уникальный, предотвращает дубликаты платежей при повторных webhook

Индексы:
- externalPaymentId - для быстрой проверки существования платежа (дедупликация)
- userId + status - для поиска платежей пользователя
- subscriptionId - для связи с подпиской

Статусы:
- pending - платеж создан, ожидает подтверждения
- completed - успешно обработан, подписка активирована/продлена
- failed - платеж не прошел
- refunded - возврат средств



 Таблица webhook_events

prisma
model WebhookEvent {
  id                String   @id @default(uuid())
  externalPaymentId String   // Может повторяться (для трейсинга)
  payload           Json     // Полный payload webhook для дебага
  signature         String?  // Подпись для валидации
  status            String   // 'pending', 'processed', 'failed', 'duplicate'
  errorMessage      String?
  retryCount        Int      @default(0)
  processedAt       DateTime?
  createdAt         DateTime @default(now())
  
  payment           Payment?
  
  @@index([externalPaymentId, status]) // Поиск обработанных событий
  @@index([status, createdAt])          // Поиск необработанных событий для retry
  @@index([createdAt])                  // Анализ по времени
}


Уникальности:
- Нет строгих уникальных ограничений (одно событие может прийти несколько раз)

Индексы:
- externalPaymentId + status - для проверки уже обработанных событий
- status + createdAt - для фоновых задач повторной обработки
- createdAt - для анализа временных паттернов

Статусы:
- pending - получено, ожидает обработки
- processed - успешно обработано
- failed - ошибка обработки (можно retry)
- duplicate - дубликат, пропущено



 Часть 2. Пошаговая логика обработчика webhook

 Псевдокод обработчика

typescript
async function handleWebhook(request: WebhookRequest) {
  const startTime = Date.now();
  const webhookId = generateUUID();
  
  try {
    // ШАГ 1: Валидация входа
    log.info('webhook_received', {
      webhookId,
      headers: request.headers,
      bodySize: request.body.length,
      timestamp: new Date().toISOString()
    });
    
    if (!request.body || typeof request.body !== 'object') {
      log.warn('webhook_invalid_body', { webhookId });
      return { status: 400, body: { error: 'Invalid request body' } };
    }
    
    // ШАГ 2: Проверка подписи/секрета
    const signature = request.headers['x-signature'] || request.headers['x-webhook-signature'];
    const secret = process.env.WEBHOOK_SECRET;
    
    if (!validateSignature(request.body, signature, secret)) {
      log.error('webhook_invalid_signature', {
        webhookId,
        signature: signature?.substring(0, 10) + '...',
        ip: request.ip
      });
      metrics.increment('webhook.signature_invalid');
      return { status: 401, body: { error: 'Invalid signature' } };
    }
    
    // ШАГ 3: Извлечение критичных полей
    const externalPaymentId = request.body.payment_id || request.body.id;
    const email = request.body.email || request.body.customer_email;
    const amount = parseFloat(request.body.amount);
    const currency = request.body.currency || 'USD';
    const paymentStatus = request.body.status; // 'success', 'failed', etc.
    
    if (!externalPaymentId) {
      log.error('webhook_missing_payment_id', { webhookId, body: request.body });
      return { status: 400, body: { error: 'Missing payment_id' } };
    }
    
    // ШАГ 4: Сохранение webhook события (для дебага и трейсинга)
    const webhookEvent = await db.webhookEvent.create({
      data: {
        externalPaymentId,
        payload: request.body,
        signature: signature?.substring(0, 50),
        status: 'pending'
      }
    });
    
    // ШАГ 5: Дедупликация - проверка существующего платежа
    const existingPayment = await db.payment.findUnique({
      where: { externalPaymentId },
      include: { subscription: true }
    });
    
    if (existingPayment) {
      log.info('webhook_duplicate_payment', {
        webhookId,
        paymentId: existingPayment.id,
        externalPaymentId,
        currentStatus: existingPayment.status
      });
      
      await db.webhookEvent.update({
        where: { id: webhookEvent.id },
        data: { status: 'duplicate', processedAt: new Date() }
      });
      
      // Идемпотентность: возвращаем успех, даже если это дубликат
      return { status: 200, body: { message: 'Payment already processed', paymentId: existingPayment.id } };
    }
    
    // ШАГ 6: Транзакция - атомарная обработка
    const result = await db.$transaction(async (tx) => {
      // 6.1: Поиск или создание пользователя
      let user = null;
      if (email) {
        user = await tx.user.findUnique({ where: { email } });
        if (!user) {
          log.warn('webhook_user_not_found', { webhookId, email, externalPaymentId });
          // В зависимости от бизнес-логики: создаем или возвращаем ошибку
          // Для MVP: создаем пользователя
          user = await tx.user.create({
            data: { email }
          });
          log.info('webhook_user_created', { webhookId, userId: user.id, email });
        }
      } else {
        // Если нет email, но есть externalPaymentId - ищем по предыдущим платежам
        const previousPayment = await tx.payment.findFirst({
          where: { externalPaymentId: { contains: externalPaymentId.substring(0, 10) } },
          orderBy: { createdAt: 'desc' }
        });
        if (previousPayment) {
          user = await tx.user.findUnique({ where: { id: previousPayment.userId } });
        }
      }
      
      if (!user) {
        throw new Error('Cannot identify user for payment');
      }
      
      // 6.2: Валидация суммы (если есть активная подписка)
      const activeSubscription = await tx.subscription.findFirst({
        where: {
          userId: user.id,
          status: 'active'
        },
        orderBy: { createdAt: 'desc' }
      });
      
      if (activeSubscription && paymentStatus === 'success') {
        const expectedAmount = activeSubscription.planAmount;
        const tolerance = 0.01; // Допустимое отклонение
        
        if (Math.abs(amount - Number(expectedAmount)) > tolerance) {
          log.warn('webhook_amount_mismatch', {
            webhookId,
            expected: expectedAmount,
            received: amount,
            subscriptionId: activeSubscription.id
          });
          // Решение: принимаем платеж, но логируем предупреждение
          // В прод: можно добавить алерт или ручную проверку
        }
      }
      
      // 6.3: Создание платежа
      const paymentStatusDb = paymentStatus === 'success' ? 'completed' : 
                              paymentStatus === 'failed' ? 'failed' : 'pending';
      
      const payment = await tx.payment.create({
        data: {
          userId: user.id,
          subscriptionId: activeSubscription?.id || null,
          externalPaymentId,
          amount,
          currency,
          status: paymentStatusDb,
          webhookEventId: webhookEvent.id,
          processedAt: paymentStatusDb === 'completed' ? new Date() : null
        }
      });
      
      // 6.4: Активация или продление подписки (только для успешных платежей)
      if (paymentStatus === 'success') {
        if (activeSubscription) {
          // Продление существующей подписки
          const newExpiresAt = calculateNewExpiry(activeSubscription.expiresAt);
          await tx.subscription.update({
            where: { id: activeSubscription.id },
            data: {
              expiresAt: newExpiresAt,
              status: 'active',
              updatedAt: new Date()
            }
          });
          
          log.info('webhook_subscription_renewed', {
            webhookId,
            subscriptionId: activeSubscription.id,
            newExpiresAt
          });
        } else {
          // Создание новой подписки
          // Предполагаем, что planId и planAmount приходят в webhook или определяются по сумме
          const planId = request.body.plan_id || determinePlanByAmount(amount);
          const planAmount = amount;
          
          const newSubscription = await tx.subscription.create({
            data: {
              userId: user.id,
              status: 'active',
              planId,
              planAmount,
              startedAt: new Date(),
              expiresAt: calculateInitialExpiry() // +1 месяц, +1 год и т.д.
            }
          });
          
          // Обновляем payment с subscriptionId
          await tx.payment.update({
            where: { id: payment.id },
            data: { subscriptionId: newSubscription.id }
          });
          
          log.info('webhook_subscription_created', {
            webhookId,
            subscriptionId: newSubscription.id,
            userId: user.id
          });
        }
      }
      
      // 6.5: Обновление статуса webhook события
      await tx.webhookEvent.update({
        where: { id: webhookEvent.id },
        data: {
          status: 'processed',
          processedAt: new Date()
        }
      });
      
      return { payment, user };
    }, {
      timeout: 10000, // 10 секунд таймаут транзакции
      isolationLevel: 'Serializable' // Максимальная изоляция для предотвращения race conditions
    });
    
    // ШАГ 7: Успешный ответ
    metrics.increment('webhook.processed.success');
    metrics.timing('webhook.processing_time', Date.now() - startTime);
    
    log.info('webhook_processed_success', {
      webhookId,
      paymentId: result.payment.id,
      userId: result.user.id,
      processingTime: Date.now() - startTime
    });
    
    return {
      status: 200,
      body: {
        message: 'Webhook processed successfully',
        paymentId: result.payment.id
      }
    };
    
  } catch (error) {
    // ШАГ 8: Обработка ошибок
    const errorId = generateUUID();
    
    log.error('webhook_processing_error', {
      webhookId,
      errorId,
      error: error.message,
      stack: error.stack,
      externalPaymentId: request.body?.payment_id || request.body?.id,
      processingTime: Date.now() - startTime
    });
    
    metrics.increment('webhook.processed.error');
    
    // Обновляем статус webhook события
    try {
      await db.webhookEvent.update({
        where: { id: webhookEvent?.id },
        data: {
          status: 'failed',
          errorMessage: error.message.substring(0, 500),
          retryCount: { increment: 1 }
        }
      });
    } catch (updateError) {
      log.error('webhook_event_update_failed', { webhookId, error: updateError.message });
    }
    
    // Определяем статус ответа
    if (error.message.includes('timeout') || error.message.includes('connection')) {
      // 5xx - временная ошибка, можно retry
      return { status: 503, body: { error: 'Service temporarily unavailable', errorId } };
    } else if (error.message.includes('validation') || error.message.includes('Invalid')) {
      // 4xx - клиентская ошибка, retry не поможет
      return { status: 400, body: { error: 'Invalid request', errorId } };
    } else {
      // 5xx - серверная ошибка
      return { status: 500, body: { error: 'Internal server error', errorId } };
    }
  }
}

// Вспомогательные функции
function validateSignature(body: any, signature: string, secret: string): boolean {
  const payload = JSON.stringify(body);
  const expectedSignature = crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('hex');
  return crypto.timingSafeEqual(
    Buffer.from(signature || ''),
    Buffer.from(expectedSignature)
  );
}

function calculateNewExpiry(currentExpiresAt: DateTime | null): DateTime {
  const base = currentExpiresAt || new Date();
  const newDate = new Date(base);
  newDate.setMonth(newDate.getMonth() + 1); // +1 месяц
  return newDate;
}

function calculateInitialExpiry(): DateTime {
  const date = new Date();
  date.setMonth(date.getMonth() + 1); // +1 месяц
  return date;
}

function determinePlanByAmount(amount: number): string {
  // Логика определения плана по сумме
  if (amount >= 100) return 'premium';
  if (amount >= 50) return 'standard';
  return 'basic';
}


 Обоснование статусов ответов:

- 200 OK - успешная обработка (включая дубликаты - идемпотентность)
- 400 Bad Request - невалидные данные (нет payment_id, невалидный body)
- 401 Unauthorized - невалидная подпись
- 500 Internal Server Error - серверная ошибка (БД, логика)
- 503 Service Unavailable - временная недоступность (таймаут, перегрузка)



 Часть 3. Edge cases

 1. Webhook пришел дважды

Решение:
- Проверка externalPaymentId в БД перед обработкой
- Если платеж существует → возвращаем 200, помечаем webhook_event как duplicate
- Идемпотентность: повторный запрос не меняет состояние системы



 2. Webhook пришел раньше создания user

Решение:
- Если email есть в webhook → создаем пользователя автоматически
- Если email нет → ищем по предыдущим платежам с похожим externalPaymentId
- Если не нашли → возвращаем 400 с требованием email
- Логирование: предупреждение о создании пользователя через webhook



 3. Webhook пришел без email, но есть externalPaymentId

Решение:
- Ищем предыдущие платежи с похожим externalPaymentId (по префиксу или паттерну)
- Если нашли → используем userId из предыдущего платежа
- Если не нашли → возвращаем 400 (требуем email или user_id)
- Альтернатива: если платежная система гарантирует уникальность externalPaymentId → можно создать анонимного пользователя



 4. Webhook пришел с другой суммой, чем план

Решение:
- Логируем предупреждение с разницей сумм
- Принимаем платеж (сумма может отличаться из-за налогов, скидок, валютных конвертаций)
- Активируем/продлеваем подписку
- Алерт: если разница > 10% → отправляем алерт для ручной проверки
- В прод: можно добавить валидацию с белым списком допустимых сумм



 5. Webhook пришел через неделю

Решение:
- Проверяем createdAt в payload (если есть)
- Если событие старше 7 дней → логируем предупреждение, но обрабатываем
- Если подписка уже истекла → активируем новую подписку с текущей датой
- Если подписка активна → продлеваем от текущей даты истечения
- Метрика: время между событием и обработкой



 6. Сервер упал после записи payment, но до subscription

Решение:
- Транзакция: все операции в одной транзакции БД → либо все, либо ничего
- Восстановление: фоновый джоб проверяет платежи со статусом completed, но без обновленной подписки
- Джоб восстановления:
  typescript
  async function recoverFailedSubscriptions() {
    const orphanPayments = await db.payment.findMany({
      where: {
        status: 'completed',
        subscription: null // или subscription.status !== 'active'
      },
      include: { user: true }
    });
    
    for (const payment of orphanPayments) {
      await activateSubscriptionForPayment(payment);
    }
  }
  
- Логирование: при каждом платеже логируем шаги транзакции



 Часть 4. Debuggability и наблюдаемость

 Минимальные логи (обязательные поля)

 1. При получении webhook:
typescript
log.info('webhook_received', {
  webhookId: string,           // Уникальный ID для трейсинга
  timestamp: ISO string,       // Время получения
  externalPaymentId: string,   // ID платежа от Tilda
  ip: string,                  // IP отправителя
  userAgent: string,            // User-Agent
  bodySize: number,            // Размер payload
  signaturePresent: boolean    // Есть ли подпись
});


 2. При валидации:
typescript
log.info('webhook_validated', {
  webhookId: string,
  signatureValid: boolean,
  hasEmail: boolean,
  hasPaymentId: boolean,
  amount: number
});


 3. При дедупликации:
typescript
log.info('webhook_duplicate_check', {
  webhookId: string,
  externalPaymentId: string,
  isDuplicate: boolean,
  existingPaymentId?: string
});


 4. При обработке платежа:
typescript
log.info('payment_created', {
  webhookId: string,
  paymentId: string,
  userId: string,
  externalPaymentId: string,
  amount: number,
  status: string
});


 5. При активации подписки:
typescript
log.info('subscription_updated', {
  webhookId: string,
  subscriptionId: string,
  userId: string,
  action: 'created' | 'renewed',
  expiresAt: ISO string,
  previousExpiresAt?: ISO string
});


 6. При ошибках:
typescript
log.error('webhook_error', {
  webhookId: string,
  errorId: string,            // Уникальный ID ошибки
  error: string,              // Сообщение ошибки
  stack: string,              // Stack trace
  externalPaymentId: string,
  userId?: string,
  step: string,               // На каком шаге упало
  processingTime: number      // Сколько времени обрабатывалось
});


 7. При транзакции:
typescript
log.info('transaction_started', {
  webhookId: string,
  externalPaymentId: string
});

log.info('transaction_committed', {
  webhookId: string,
  duration: number
});


 Метрики (Prometheus/Grafana)

 Счетчики (Counters):
- webhook_received_total - всего получено webhook
- webhook_processed_success_total - успешно обработано
- webhook_processed_error_total - ошибок обработки
- webhook_signature_invalid_total - невалидных подписей
- webhook_duplicate_total - дубликатов
- payment_created_total - создано платежей
- subscription_activated_total - активировано подписок
- subscription_renewed_total - продлено подписок

 Гистограммы (Histograms):
- webhook_processing_duration_seconds - время обработки webhook
- webhook_to_payment_delay_seconds - задержка между событием и обработкой
- transaction_duration_seconds - длительность транзакций БД

 Gauge:
- webhook_events_pending - количество необработанных событий


 Метрики (Prometheus/Grafana)

 Счетчики (Counters):
- webhook_received_total - всего получено webhook
- webhook_processed_success_total - успешно обработано
- webhook_processed_error_total - ошибок обработки
- webhook_signature_invalid_total - невалидных подписей
- webhook_duplicate_total - дубликатов
- payment_created_total - создано платежей
- subscription_activated_total - активировано подписок
- subscription_renewed_total - продлено подписок

 Гистограммы (Histograms):
- webhook_processing_duration_seconds - время обработки webhook
- webhook_to_payment_delay_seconds - задержка между событием и обработкой
- transaction_duration_seconds - длительность транзакций БД

 Gauge:
- webhook_events_pending - количество необработанных событий
- payments_orphaned - платежи без подписок (для восстановления)

 Алерты

 Критичные (PagerDuty/Slack):
1. Высокий процент ошибок webhook
   - Условие: webhook_processed_error_total / webhook_received_total > 0.1 за 5 минут
   - Действие: алерт в Slack + PagerDuty

2. Много невалидных подписей
   - Условие: webhook_signature_invalid_total > 10 за 5 минут
   - Действие: возможна атака или проблема с секретом

3. Платежи не активируют подписки
   - Условие: payments_orphaned > 5 за 10 минут
   - Действие: запуск джоба восстановления + алерт

4. Высокое время обработки
   - Условие: p99(webhook_processing_duration_seconds) > 5 секунд
   - Действие: возможна проблема с БД или нагрузкой

 Предупреждения (только Slack):
1. Много дубликатов
   - Условие: webhook_duplicate_total > 20 за час
   - Возможна проблема с retry логикой у Tilda

2. Задержка обработки
   - Условие: p50(webhook_to_payment_delay_seconds) > 3600 (1 час)
   - События приходят с большой задержкой

3. Несоответствие сумм
   - Условие: разница между planAmount и payment.amount > 10%
   - Ручная проверка требуется

 Сохранение payload для дебага

- Все webhook события сохраняются в webhook_events.payload (JSON)
- TTL: храним минимум 90 дней
- Размер: ограничение на размер payload (например, 100KB)
- Поиск: индекс по externalPaymentId для быстрого поиска

 Структурированное логирование

- Формат: JSON (для парсинга в ELK/DataDog)
- Уровни: info, warn, error
- Контекст: всегда включаем webhookId, externalPaymentId, userId
- Трейсинг: traceId для распределенных систем (если есть)



 Резюме по защите от проблем

 Идемпотентность:
- Уникальный externalPaymentId предотвращает дубликаты платежей
- Проверка существования перед созданием
- Возврат 200 на дубликаты

 Транзакции:
- Все операции в одной транзакции БД
- Уровень изоляции Serializable
- Таймаут транзакции 10 секунд

 Восстановление:
- Фоновый джоб для восстановления orphan платежей
- Сохранение всех webhook событий для реплея
- Retry механизм для failed событий

 Валидация:
- Проверка подписи перед обработкой
- Валидация обязательных полей
- Проверка формата данных

 Дебаг:
- Полный payload в БД
- Структурированные логи с контекстом
- Метрики и алерты для мониторинга

