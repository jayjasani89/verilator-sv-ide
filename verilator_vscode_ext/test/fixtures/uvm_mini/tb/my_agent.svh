typedef uvm_sequencer #(my_item) my_sequencer;

class my_agent extends uvm_agent;
  `uvm_component_utils(my_agent)
  my_cfg       cfg;
  my_driver    drv;
  my_monitor   mon;
  my_sequencer sqr;

  function new(string name, uvm_component parent);
    super.new(name, parent);
  endfunction

  virtual function void build_phase(uvm_phase phase);
    super.build_phase(phase);
    drv = my_driver::type_id::create("drv", this);
    mon = my_monitor::type_id::create("mon", this);
    sqr = new("sqr", this);
    drv.cfg = cfg;
    mon.cfg = cfg;
  endfunction
endclass
