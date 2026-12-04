import { EventEmitter } from 'node:events';

/**
 * Canal interno por donde viajan los cambios de estado.
 *
 * Lo usan las conexiones SSE del panel y de la app para enterarse de una alerta
 * nueva sin estar preguntando cada pocos segundos. Vive en memoria: si el
 * servidor se reinicia, los clientes se reconectan y vuelven a pedir el estado
 * actual, que es la fuente de verdad.
 */
export type AlertEvent =
  | { type: 'alerta_nueva'; alertId: string }
  | { type: 'alerta_finalizada'; alertId: string }
  /** Coordinación mandó una actualización: cambia la nota de la alerta en curso. */
  | { type: 'alerta_actualizada'; alertId: string }
  | { type: 'reporte'; alertId: string; personId: string }
  | { type: 'aviso_externo'; signalId: string }
  | { type: 'incidente'; incidentId: string }
  /** Mensaje o cambio en una conversación de soporte. Lleva a quién le importa. */
  | { type: 'chat'; threadId: string; personId: string; assignedTo: string | null }
  /** Llegó o cambió un reporte de riesgo. */
  | { type: 'riesgo'; reportId: string; reporterId: string };

class AlertBus extends EventEmitter {
  emitEvent(event: AlertEvent): void {
    this.emit('event', event);
  }

  onEvent(listener: (event: AlertEvent) => void): () => void {
    this.on('event', listener);
    return () => this.off('event', listener);
  }
}

export const alertBus = new AlertBus();

// Durante una alerta roja hay miles de reportes y varias pantallas conectadas.
alertBus.setMaxListeners(200);
