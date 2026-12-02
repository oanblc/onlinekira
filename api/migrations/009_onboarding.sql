-- D5: sözleşme sistemden önce başlamış dosyalar: bu döneme kadar kiralar sistem dışı ödenmiş sayılır
ALTER TABLE leases ADD COLUMN onboarded_from text;
