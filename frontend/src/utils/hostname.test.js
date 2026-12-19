import { describe, test, expect } from 'vitest';
import { buildHostname } from './hostname';

describe('buildHostname', () => {
  test('devuelve vacío si faltan campos requeridos', () => {
    expect(buildHostname({ edifCode: 'JR', tipoCode: 'PC', pisoCode: '', sectorCode: 'ADM', nextNum: '1', esConsultorio: false }))
      .toEqual({ hostname: '', display: '' });
  });

  test('arma Edificio-Piso-Sector-Num (sin Tipo) para computadoras (PC/NB)', () => {
    expect(buildHostname({ edifCode: 'JR', tipoCode: 'PC', pisoCode: 'P1', sectorCode: 'ADM', nextNum: '4', esConsultorio: false }))
      .toEqual({ display: 'JR-P1-ADM-04', hostname: 'JRP1ADM04' });
    expect(buildHostname({ edifCode: 'JR', tipoCode: 'NB', pisoCode: 'P2', sectorCode: 'AUD', nextNum: '1', esConsultorio: false }))
      .toEqual({ display: 'JR-P2-AUD-01', hostname: 'JRP2AUD01' });
  });

  test('arma Tipo-Piso-Edificio-Num para especiales (TT/LL/CAM/FID)', () => {
    expect(buildHostname({ edifCode: 'JR', tipoCode: 'TT', pisoCode: 'PB', sectorCode: '', nextNum: '2', esConsultorio: false }))
      .toEqual({ display: 'TT-PB-JR-02', hostname: 'TTPBJR02' });
  });

  test('arma CAM-Edificio-Piso-Num para cámaras (formato de HikCentral)', () => {
    expect(buildHostname({ edifCode: 'JR', tipoCode: 'CAM', pisoCode: 'P3', sectorCode: '', nextNum: '31', esConsultorio: false }))
      .toEqual({ display: 'CAM-JR-P3-31', hostname: 'CAMJRP331' });
  });

  test('cámara con número de 3 dígitos', () => {
    expect(buildHostname({ edifCode: 'ON', tipoCode: 'CAM', pisoCode: 'PB', sectorCode: '', nextNum: '105', esConsultorio: false }))
      .toEqual({ display: 'CAM-ON-PB-105', hostname: 'CAMONPB105' });
  });

  test('arma Edificio-Piso-Sector-Num (sin Tipo) cuando el sector es Consultorio', () => {
    expect(buildHostname({ edifCode: 'JR', tipoCode: 'PC', pisoCode: 'P2', sectorCode: 'CON', nextNum: '5', esConsultorio: true }))
      .toEqual({ display: 'JR-P2-CON-05', hostname: 'JRP2CON05' });
  });

  test('en consultorio no exige tipoCode/sectorCode, solo edificio+piso+numero', () => {
    expect(buildHostname({ edifCode: 'JR', tipoCode: '', pisoCode: 'P2', sectorCode: 'CON', nextNum: '5', esConsultorio: true }))
      .toEqual({ display: 'JR-P2-CON-05', hostname: 'JRP2CON05' });
  });
});
